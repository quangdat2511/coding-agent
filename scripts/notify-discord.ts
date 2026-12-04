import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";

// Each ready pull request gets one post in the team's Discord forum channel. The workflow uploads
// the post's thread ID as an artifact named after the pull request, so later events reach the same
// post without leaving anything on the pull request. Posts created before that kept the thread ID
// in a hidden marker on a pull request comment, which is still read.

const MARKER = /<!-- discord-thread: (\{.*?\}) -->/;
const BOT_LOGIN = "github-actions[bot]";
const WEBHOOK_USERNAME = "GitHub PR";
const THREAD_NAME_LIMIT = 100;
const COMMIT_TITLE_LIMIT = 150;
const RECORD_FILE = "discord-thread.json";
// The Discord PR Review Relay workflow uploads the submitted review under this name.
const RELAY_ARTIFACT = "discord-review-event";
const RELAY_WORKFLOW = "discord-pr-review-relay.yml";
// GitHub starts the relay run a few seconds after the review. A review with no relay run in this
// window around its submit time was missed, because the pull request conflicted with its base.
// The small early margin only covers clock differences between the two timestamps.
const RELAY_EARLY_MS = 5 * 1000;
const RELAY_LATE_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// CONTRIBUTING.md asks for a review within 24 hours of the request. A reviewer who has not
// reviewed by then gets a reminder, and another one every 24 hours after it.
const LATE_REVIEW_MS = DAY_MS;
// The minute of each hour at which the hourly run starts, as in the cron of discord-pr-post.yml.
export const SCHEDULE_MINUTE = 17;
const REVIEW_VERDICTS: Record<string, string> = {
  APPROVED: "đã approve",
  CHANGES_REQUESTED: "yêu cầu sửa",
  COMMENTED: "đã comment review",
};
// GitHub sends review_requested right after opened when reviewers are picked while creating the
// pull request. Those reviewers are already mentioned in the new post.
const CREATION_WINDOW_MS = 2 * 60 * 1000;
// review_requested can arrive before the run that creates the post has uploaded its artifact.
const RECORD_WAIT_MS = 60 * 1000;
const RECORD_POLL_MS = 5 * 1000;
// Each single comment and each reply in a review thread is a COMMENTED review of its own. The relay
// workflow waits two minutes after a comment, and a newer review from the same reviewer cancels
// that wait, so a burst of comments reaches Discord as one note. Reviews closer together than this
// belong to one burst. It is a minute longer than the relay's wait, so a slow runner does not split
// a burst and lose its first comments.
export const REVIEW_BURST_MS = 3 * 60 * 1000;
const PAGE_SIZE = 100;
const DISCORD_API = "https://discord.com/api/v10";
// Discord asks bot clients to name themselves in this form.
const DISCORD_USER_AGENT = "DiscordBot (https://github.com, 1.0)";

type User = { login: string };

export type PullRequestEvent = {
  action: string;
  number: number;
  requested_reviewer?: User;
  // The head commits before and after a synchronize event.
  before?: string;
  after?: string;
  pull_request: {
    title: string;
    html_url: string;
    draft: boolean;
    merged: boolean;
    user: User;
    requested_reviewers: User[];
    // In a synchronize event, about the time of the push.
    updated_at?: string;
  };
};

export type ThreadRecord = { id: string; mentioned: string[]; createdAt: string };

export type DiscordMessage = {
  content: string;
  thread_name?: string;
  applied_tags?: string[];
  allowed_mentions: { parse: string[]; users: string[] };
};

export type Plan =
  | { kind: "skip"; reason: string }
  | { kind: "create"; message: DiscordMessage; mentioned: string[] }
  // `archive` closes the post after the note, when the pull request is merged or closed.
  | { kind: "note"; message: DiscordMessage; archive?: boolean };

export type Config = { userIds: Record<string, string>; tagId?: string };

// `sameChange` is true when the push left the change of the pull request as it was, such as a
// rebase onto a newer main with no conflict to fix.
export type Push = { sha: string; title: string; reviewers: string[]; sameChange: boolean };

export type Review = {
  id: number;
  state: string;
  login: string;
  submittedAt: string;
  body?: string;
  // The head commit that the reviewer reviewed.
  commitId?: string;
};

// What a push to main did to one open pull request.
export type BranchChange =
  | { kind: "conflicted" }
  | { kind: "outdated" }
  | { kind: "unchanged"; reason: string };

// The pull request whose merge made the push to main.
export type MergedPull = { number: number; login: string };

export type GitResult = { exitCode: number; stdout: string; stderr: string };

// Runs git in the checkout of main. `env` adds variables, such as the fetch credentials.
export type Git = (args: string[], env?: Record<string, string>) => Promise<GitResult>;

// For each review that only replies in existing threads, the IDs of the comments it answered.
// A reply in the GitHub UI answers the first comment of its thread, so each ID is one thread.
export type Replies = Record<number, number[]>;

export function parseUserIds(raw: string | undefined): Record<string, string> {
  if (!raw?.trim()) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("DISCORD_USER_IDS must be a JSON object from GitHub login to Discord user ID.");
  }
  const userIds: Record<string, string> = {};
  for (const [login, id] of Object.entries(parsed)) {
    if (typeof id !== "string" || !/^\d+$/.test(id)) {
      throw new Error(`DISCORD_USER_IDS has an invalid Discord user ID for ${login}.`);
    }
    userIds[login.toLowerCase()] = id;
  }
  return userIds;
}

export function artifactName(number: number): string {
  return `discord-thread-pr-${number}`;
}

export function parseRecordJson(json: string): ThreadRecord | undefined {
  try {
    const value: unknown = JSON.parse(json);
    if (typeof value !== "object" || value === null) return undefined;
    const { id, mentioned, createdAt } = value as Record<string, unknown>;
    if (typeof id !== "string" || !/^\d+$/.test(id)) return undefined;
    if (!Array.isArray(mentioned) || !mentioned.every((login) => typeof login === "string")) {
      return undefined;
    }
    if (typeof createdAt !== "string") return undefined;
    return { id, mentioned, createdAt };
  } catch {
    return undefined;
  }
}

export function parseRecord(body: string): ThreadRecord | undefined {
  const json = MARKER.exec(body)?.[1];
  return json === undefined ? undefined : parseRecordJson(json);
}

// Artifacts download as a zip holding the one uploaded file. The central directory has the real
// sizes even when the entry was streamed with a data descriptor.
export function readZipEntry(zip: Uint8Array): string {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = zip.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error("The artifact is not a zip file.");
  const central = view.getUint32(end + 16, true);
  if (view.getUint32(central, true) !== 0x02014b50) {
    throw new Error("The artifact zip has no central directory.");
  }
  const method = view.getUint16(central + 10, true);
  const size = view.getUint32(central + 20, true);
  const local = view.getUint32(central + 42, true);
  const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
  const data = zip.subarray(start, start + size);
  if (method === 0) return new TextDecoder().decode(data);
  if (method === 8) return new TextDecoder().decode(inflateRawSync(data));
  throw new Error(`The artifact zip uses unsupported compression method ${method}.`);
}

function mention(login: string, userIds: Record<string, string>): string {
  const id = userIds[login.toLowerCase()];
  return id === undefined ? `@${login}` : `<@${id}>`;
}

function people(logins: string[], userIds: Record<string, string>): string {
  return logins.length === 0
    ? "chưa có"
    : logins.map((login) => mention(login, userIds)).join(", ");
}

function message(content: string, logins: string[], config: Config): DiscordMessage {
  const users = new Set<string>();
  for (const login of logins) {
    const id = config.userIds[login.toLowerCase()];
    if (id !== undefined) users.add(id);
  }
  return { content, allowed_mentions: { parse: [], users: [...users] } };
}

function threadName(title: string): string {
  return title.length <= THREAD_NAME_LIMIT ? title : `${title.slice(0, THREAD_NAME_LIMIT - 1)}…`;
}

function createPlan(event: PullRequestEvent, config: Config): Plan {
  const pr = event.pull_request;
  const reviewers = pr.requested_reviewers.map((reviewer) => reviewer.login);
  const content = [
    `PR #${event.number}: <${pr.html_url}>`,
    `Chủ PR: ${mention(pr.user.login, config.userIds)}`,
    `Reviewer: ${people(reviewers, config.userIds)}`,
  ].join("\n");
  const post = message(content, [pr.user.login, ...reviewers], config);
  post.thread_name = threadName(pr.title);
  if (config.tagId) post.applied_tags = [config.tagId];
  const mentioned = [pr.user.login, ...reviewers].map((login) => login.toLowerCase());
  return { kind: "create", message: post, mentioned };
}

export function planEvent(
  event: PullRequestEvent,
  record: ThreadRecord | undefined,
  config: Config,
  now: number,
): Plan {
  const pr = event.pull_request;
  const reviewers = pr.requested_reviewers.map((reviewer) => reviewer.login);
  switch (event.action) {
    case "opened":
      if (pr.draft) return { kind: "skip", reason: "Draft pull request." };
      if (record) return { kind: "skip", reason: "The post already exists." };
      return createPlan(event, config);
    case "ready_for_review":
      if (!record) return createPlan(event, config);
      return {
        kind: "note",
        message: message(
          `PR đã sẵn sàng review lại. Reviewer: ${people(reviewers, config.userIds)}`,
          reviewers,
          config,
        ),
      };
    case "reopened":
      if (pr.draft) return { kind: "skip", reason: "Draft pull request." };
      if (!record) return createPlan(event, config);
      return { kind: "note", message: message("PR được mở lại.", [], config) };
    case "converted_to_draft":
      if (!record) return { kind: "skip", reason: "No post for this pull request." };
      return {
        kind: "note",
        message: message("PR đã chuyển về Draft, tạm dừng review.", [], config),
      };
    case "review_requested": {
      const reviewer = event.requested_reviewer?.login;
      if (reviewer === undefined) return { kind: "skip", reason: "A team was requested." };
      if (pr.draft) return { kind: "skip", reason: "Draft pull request." };
      if (!record) return { kind: "skip", reason: "No post for this pull request." };
      const justCreated = now - Date.parse(record.createdAt) < CREATION_WINDOW_MS;
      if (justCreated && record.mentioned.includes(reviewer.toLowerCase())) {
        return { kind: "skip", reason: `${reviewer} is already mentioned in the new post.` };
      }
      return {
        kind: "note",
        message: message(
          `${mention(reviewer, config.userIds)} được request review.`,
          [reviewer],
          config,
        ),
      };
    }
    case "closed":
      if (!record) return { kind: "skip", reason: "No post for this pull request." };
      return {
        kind: "note",
        message: message(
          pr.merged ? "PR đã được merge vào `main`." : "PR đã đóng, không merge.",
          [],
          config,
        ),
        archive: true,
      };
    default:
      return { kind: "skip", reason: `Nothing to post for ${event.action}.` };
  }
}

export function planPush(
  event: PullRequestEvent,
  record: ThreadRecord | undefined,
  config: Config,
  push: Push | undefined,
): Plan {
  if (event.pull_request.draft) return { kind: "skip", reason: "Draft pull request." };
  if (!record) return { kind: "skip", reason: "No post for this pull request." };
  if (!push) return { kind: "skip", reason: "No details about the push." };
  // The reviewers have nothing new to read, so the push does not ping them.
  if (push.sameChange) {
    return { kind: "skip", reason: "The push left the change of the pull request as it was." };
  }
  const content = [
    `Chủ PR vừa push code mới: \`${push.sha.slice(0, 7)}\` ${push.title}`,
    `Reviewer: ${people(push.reviewers, config.userIds)}`,
  ].join("\n");
  return { kind: "note", message: message(content, push.reviewers, config) };
}

function closeTogether(earlier: Review, later: Review): boolean {
  return Date.parse(later.submittedAt) - Date.parse(earlier.submittedAt) < REVIEW_BURST_MS;
}

// The COMMENTED reviews in the burst that ends at `review`: `review` itself when it is a comment,
// and the comments from the same reviewer just before it, oldest first. Returns undefined when
// `review` is a comment and the same reviewer submitted another review soon after it, because the
// run for that newer review reports this one too.
export function reviewBurst(review: Review, history: Review[]): Review[] | undefined {
  const login = review.login.toLowerCase();
  const own = history
    .filter((other) => other.login.toLowerCase() === login)
    .sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt));
  const index = own.findIndex((other) => other.id === review.id);
  const commented = review.state === "COMMENTED";
  if (index === -1) return commented ? [review] : [];
  const next = own[index + 1];
  if (commented && next !== undefined && closeTogether(review, next)) return undefined;

  const burst = commented ? [review] : [];
  let later = review;
  for (const earlier of own.slice(0, index).reverse()) {
    if (earlier.state !== "COMMENTED" || !closeTogether(earlier, later)) break;
    burst.unshift(earlier);
    later = earlier;
  }
  return burst;
}

// What a burst of comments says: "đã comment review (2 lần), trả lời 10 thread" for a comment, or
// "đã approve, kèm 2 lần comment, trả lời 10 thread" for a verdict that follows comments.
function burstText(review: Review, verdict: string, burst: Review[], replies: Replies): string {
  let fresh = 0;
  const threads = new Set<number>();
  for (const item of burst) {
    const answered = item.body ? [] : (replies[item.id] ?? []);
    if (answered.length === 0) fresh++;
    for (const thread of answered) threads.add(thread);
  }
  const replied = threads.size > 0 ? `trả lời ${threads.size} thread` : "";
  if (review.state === "COMMENTED") {
    if (fresh === 0) return `đã ${replied}`;
    const count = fresh > 1 ? ` (${fresh} lần)` : "";
    return `${verdict}${count}${replied ? `, ${replied}` : ""}`;
  }
  const extra = [fresh > 0 ? `${fresh} lần comment` : "", replied].filter(Boolean);
  return extra.length > 0 ? `${verdict}, kèm ${extra.join(", ")}` : verdict;
}

export function planReview(
  author: string,
  review: Review,
  history: Review[],
  record: ThreadRecord | undefined,
  config: Config,
  replies: Replies = {},
): Plan {
  const verdict = REVIEW_VERDICTS[review.state];
  if (verdict === undefined) {
    return { kind: "skip", reason: `Nothing to post for a ${review.state} review.` };
  }
  // The author's replies to review threads also arrive as reviews.
  if (!review.login || review.login.toLowerCase() === author.toLowerCase()) {
    return { kind: "skip", reason: "The review is not from a reviewer." };
  }
  if (review.login.endsWith("[bot]")) return { kind: "skip", reason: "A bot reviewed." };
  if (!record) return { kind: "skip", reason: "No post for this pull request." };
  const burst = reviewBurst(review, history);
  if (burst === undefined) {
    return { kind: "skip", reason: "A newer review from the same reviewer reports this one." };
  }
  const text = burstText(review, verdict, burst, replies);
  const content = `${mention(review.login, config.userIds)} ${text}. ${mention(author, config.userIds)}`;
  return { kind: "note", message: message(content, [author], config) };
}

function isReviewer(login: string, author: string): boolean {
  return login !== "" && login.toLowerCase() !== author.toLowerCase() && !login.endsWith("[bot]");
}

// The reviews on the head commit `before` that no relay run reported. GitHub starts no
// pull_request_review workflow while the pull request conflicts with its base, so those reviews
// never reached the post. Every review starts a relay run, also the ones the relay skips, so each
// run is matched to one review close to it in time. Only reviews from a person other than the
// author, made after the post was created, count as missed. A review submitted after the push, from
// a page that still showed `before`, gets its relay run under the new head, so it is left out.
export function missedReviews(
  author: string,
  before: string,
  history: Review[],
  relayRuns: string[],
  record: ThreadRecord,
  pushedAt?: string,
): Review[] {
  const pushed = pushedAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(pushedAt);
  const onHead = history
    .filter((review) => review.commitId === before && Date.parse(review.submittedAt) <= pushed)
    .sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt));
  const runs = relayRuns.map((createdAt) => Date.parse(createdAt)).sort((a, b) => a - b);
  // A run starts just after its review, so it goes to the latest review before it that has no
  // run yet.
  const reported = new Set<number>();
  for (const start of runs) {
    let latest: Review | undefined;
    for (const review of onHead) {
      const at = Date.parse(review.submittedAt);
      if (reported.has(review.id) || at > start + RELAY_EARLY_MS) continue;
      if (at >= start - RELAY_LATE_MS) latest = review;
    }
    if (latest) reported.add(latest.id);
  }
  const posted = Date.parse(record.createdAt);
  return onHead.filter(
    (review) =>
      !reported.has(review.id) &&
      REVIEW_VERDICTS[review.state] !== undefined &&
      isReviewer(review.login, author) &&
      Date.parse(review.submittedAt) >= posted,
  );
}

// One late note for each reviewer. It names the reviewer's latest verdict and counts the comments
// as a burst does.
export function planLateReviews(
  author: string,
  missed: Review[],
  config: Config,
  replies: Replies = {},
): Plan[] {
  const byReviewer = new Map<string, Review[]>();
  for (const review of missed) {
    const login = review.login.toLowerCase();
    byReviewer.set(login, [...(byReviewer.get(login) ?? []), review]);
  }
  const plans: Plan[] = [];
  for (const own of byReviewer.values()) {
    let subject: Review | undefined;
    for (const review of own) {
      if (subject === undefined || review.state !== "COMMENTED" || subject.state === "COMMENTED") {
        subject = review;
      }
    }
    const verdict = subject && REVIEW_VERDICTS[subject.state];
    if (subject === undefined || verdict === undefined) continue;
    const burst = own.filter((review) => review.state === "COMMENTED");
    const text = burstText(subject, verdict, burst, replies);
    const content = `${mention(subject.login, config.userIds)} ${text} (báo trễ vì lúc đó PR đang conflict với \`main\`). ${mention(author, config.userIds)}`;
    plans.push({ kind: "note", message: message(content, [author], config) });
  }
  return plans;
}

// The note for a pull request that a push to main made conflict. It mentions the author. A branch
// that is only out of date gets no note: every merge into main makes every open pull request out of
// date, and the merge box on GitHub already says so, because the ruleset requires an up-to-date
// branch.
export function planMainPush(
  author: string,
  change: BranchChange,
  merged: MergedPull | undefined,
  after: string,
  config: Config,
): Plan {
  if (change.kind === "unchanged") return { kind: "skip", reason: change.reason };
  if (change.kind === "outdated") {
    return { kind: "skip", reason: "The branch is out of date, which GitHub shows itself." };
  }
  const cause = merged
    ? `sau khi #${merged.number} của ${mention(merged.login, config.userIds)} được merge`
    : `sau commit \`${after.slice(0, 7)}\` mới trên \`main\``;
  const lines = [
    `${mention(author, config.userIds)} PR đang conflict với \`main\` ${cause}.`,
    "Khi còn conflict, GitHub không chạy CI và không báo review mới vào post này. Rebase lên `main` để gỡ conflict. Review trong lúc conflict sẽ được báo bù ở lần push sau.",
  ];
  return { kind: "note", message: message(lines.join("\n"), [author], config) };
}

// One event of a pull request timeline. `reviewer` is set on a review_requested event for a user.
export type TimelineEvent = { event: string; createdAt: string; reviewer?: string };

// A pending reviewer and the time their wait started.
export type Waiting = { login: string; since: string };

// When the wait of each pending reviewer started: the latest request for them, or the latest ready
// for review or reopen when that came later, because a draft or a closed pull request is not
// waiting for anyone. A pending reviewer without a request event in the timeline is left out.
export function waitingSince(pending: string[], timeline: TimelineEvent[]): Waiting[] {
  let reviewable = Number.NEGATIVE_INFINITY;
  const requested = new Map<string, number>();
  for (const item of timeline) {
    const at = Date.parse(item.createdAt);
    if (Number.isNaN(at)) continue;
    if (item.event === "ready_for_review" || item.event === "reopened") {
      reviewable = Math.max(reviewable, at);
    }
    if (item.event === "review_requested" && item.reviewer) {
      const login = item.reviewer.toLowerCase();
      requested.set(login, Math.max(requested.get(login) ?? at, at));
    }
  }
  const waiting: Waiting[] = [];
  for (const login of pending) {
    const at = requested.get(login.toLowerCase());
    if (at === undefined) continue;
    waiting.push({ login, since: new Date(Math.max(at, reviewable)).toISOString() });
  }
  return waiting;
}

// Whether the hourly run reminds a reviewer who has waited `wait` milliseconds, counted up to the
// start of the hour of the run (scheduledHour). Exactly one hourly slot in each day of waiting
// matches: the first hour after 24 hours, after 48 hours, and so on. A reviewer is reminded once a day without any record of earlier reminders.
export function dueThisHour(wait: number): boolean {
  return wait >= LATE_REVIEW_MS && (wait - LATE_REVIEW_MS) % DAY_MS < HOUR_MS;
}

// The start of the hour that the hourly run at `now` belongs to. GitHub can start a scheduled run
// late, so the hour counts from SCHEDULE_MINUTE: a run up to 59 minutes late keeps its own hour.
export function scheduledHour(now: number): number {
  return Math.floor((now - SCHEDULE_MINUTE * 60 * 1000) / HOUR_MS) * HOUR_MS;
}

// One reminder for the late reviewers of the pull request. `waiting` holds only the reviewers who
// owe a review, without the author or bots. With "due", as in the hourly run, only the reviewers
// whose daily reminder falls in the hour of the run count. With "all", as in a run by hand, every
// reviewer who waited longer than LATE_REVIEW_MS counts.
export function planReminder(
  waiting: Waiting[],
  config: Config,
  now: number,
  mode: "due" | "all",
): Plan {
  const slot = mode === "due" ? scheduledHour(now) : now;
  const late = waiting.filter((item) => {
    const wait = slot - Date.parse(item.since);
    return mode === "due" ? dueThisHour(wait) : wait >= LATE_REVIEW_MS;
  });
  if (late.length === 0) return { kind: "skip", reason: "No reviewer is due a reminder." };
  const parts = late.map((item) => {
    const days = Math.floor((slot - Date.parse(item.since)) / DAY_MS);
    return `${mention(item.login, config.userIds)} chưa review sau ${days} ngày`;
  });
  const content = `Nhắc review: ${parts.join(", ")}.`;
  return {
    kind: "note",
    message: message(
      content,
      late.map((item) => item.login),
      config,
    ),
  };
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export type Dependencies = {
  fetch: Fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  git: Git;
};

async function runGit(args: string[], env: Record<string, string> = {}): Promise<GitResult> {
  const child = Bun.spawn(["git", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
}

const defaults: Dependencies = {
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  git: runGit,
};

type GitHubContext = {
  env: Record<string, string | undefined>;
  fetch: Fetch;
  number: number;
};

function githubFetch(context: GitHubContext, path: string, init: RequestInit = {}) {
  const api = context.env.GITHUB_API_URL ?? "https://api.github.com";
  return context.fetch(`${api}/repos/${context.env.GITHUB_REPOSITORY}${path}`, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${context.env.GITHUB_TOKEN}`,
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
}

async function github(context: GitHubContext, path: string): Promise<unknown> {
  const response = await githubFetch(context, path);
  if (!response.ok) throw new Error(`GitHub ${path} failed with ${response.status}.`);
  return response.json();
}

type Artifact = { id: number; name: string; expired: boolean; created_at: string };

async function downloadArtifact(context: GitHubContext, id: number): Promise<string> {
  // GitHub redirects to signed storage, which must not receive the GitHub token.
  const path = `/actions/artifacts/${id}/zip`;
  let download = await githubFetch(context, path, { redirect: "manual" });
  const location = download.headers.get("location");
  if (location !== null) download = await context.fetch(location);
  if (!download.ok) throw new Error(`GitHub ${path} failed with ${download.status}.`);
  return readZipEntry(new Uint8Array(await download.arrayBuffer()));
}

async function findArtifactRecord(context: GitHubContext): Promise<ThreadRecord | undefined> {
  const name = artifactName(context.number);
  const { artifacts } = (await github(context, `/actions/artifacts?name=${name}&per_page=100`)) as {
    artifacts: Artifact[];
  };
  // If a pull request ever got two posts, later events keep going to the first one.
  const [artifact] = artifacts
    .filter((candidate) => candidate.name === name && !candidate.expired)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  if (artifact === undefined) return undefined;
  return parseRecordJson(await downloadArtifact(context, artifact.id));
}

async function findCommentRecord(context: GitHubContext): Promise<ThreadRecord | undefined> {
  const comments = (await github(
    context,
    `/issues/${context.number}/comments?per_page=100`,
  )) as Array<{ body?: string; user?: User }>;
  for (const comment of comments) {
    if (comment.user?.login !== BOT_LOGIN) continue;
    const record = parseRecord(comment.body ?? "");
    if (record) return record;
  }
  return undefined;
}

async function findRecord(context: GitHubContext): Promise<ThreadRecord | undefined> {
  return (await findArtifactRecord(context)) ?? (await findCommentRecord(context));
}

// The requested reviewers and everyone who already reviewed, without the author or bots.
async function pushDetails(
  context: GitHubContext,
  event: PullRequestEvent,
  history: Review[],
): Promise<Omit<Push, "sameChange">> {
  const sha = event.after;
  if (!sha) throw new Error("The synchronize event has no head commit.");
  const commit = (await github(context, `/commits/${sha}`)) as { commit?: { message?: string } };
  const [title = ""] = (commit.commit?.message ?? "").split("\n");
  const author = event.pull_request.user.login.toLowerCase();
  const reviewers: string[] = [];
  const candidates = [
    ...event.pull_request.requested_reviewers.map((reviewer) => reviewer.login),
    ...history.map((review) => review.login),
  ];
  for (const login of candidates) {
    if (!login || login.toLowerCase() === author || login.endsWith("[bot]")) continue;
    if (reviewers.some((known) => known.toLowerCase() === login.toLowerCase())) continue;
    reviewers.push(login);
  }
  const short =
    title.length <= COMMIT_TITLE_LIMIT ? title : `${title.slice(0, COMMIT_TITLE_LIMIT - 1)}…`;
  return { sha, title: short, reviewers };
}

// Every item of a paged GitHub list. `items` takes the items out of the answer for one page.
async function listPages<T>(
  context: GitHubContext,
  path: string,
  items: (answer: unknown) => T[],
): Promise<T[]> {
  const all: T[] = [];
  const separator = path.includes("?") ? "&" : "?";
  for (let page = 1; ; page++) {
    const batch = items(
      await github(context, `${path}${separator}per_page=${PAGE_SIZE}&page=${page}`),
    );
    all.push(...batch);
    if (batch.length < PAGE_SIZE) return all;
  }
}

type ReviewItem = {
  id?: unknown;
  state?: unknown;
  user?: User | null;
  submitted_at?: unknown;
  body?: unknown;
  commit_id?: unknown;
};

// Every submitted review on the pull request, oldest first.
async function listReviews(context: GitHubContext): Promise<Review[]> {
  const items = await listPages(
    context,
    `/pulls/${context.number}/reviews`,
    (answer) => answer as ReviewItem[],
  );
  const reviews: Review[] = [];
  for (const item of items) {
    const { id, state, submitted_at: submittedAt } = item;
    if (typeof id !== "number" || typeof state !== "string") continue;
    if (typeof submittedAt !== "string") continue;
    const body = typeof item.body === "string" ? item.body : "";
    const login = item.user?.login ?? "";
    const review: Review = { id, state, login, submittedAt, body };
    if (typeof item.commit_id === "string") review.commitId = item.commit_id;
    reviews.push(review);
  }
  return reviews;
}

// The comments a review answered, when every comment in it is a reply in an existing thread.
// Empty when the review starts at least one new thread.
async function threadReplies(context: GitHubContext, reviewId: number): Promise<number[]> {
  const comments = (await github(
    context,
    `/pulls/${context.number}/reviews/${reviewId}/comments?per_page=${PAGE_SIZE}`,
  )) as Array<{ in_reply_to_id?: unknown }>;
  const answered: number[] = [];
  for (const comment of comments) {
    if (typeof comment.in_reply_to_id !== "number") return [];
    answered.push(comment.in_reply_to_id);
  }
  return answered;
}

// The thread replies of each comment in `burst` that has no body.
async function burstReplies(context: GitHubContext, burst: Review[]): Promise<Replies> {
  const replies: Replies = {};
  for (const item of burst) {
    if (!item.body) replies[item.id] = await threadReplies(context, item.id);
  }
  return replies;
}

// The late notes for the reviews on the previous head commit that the relay missed.
async function lateReviewPlans(
  context: GitHubContext,
  event: PullRequestEvent,
  record: ThreadRecord,
  config: Config,
  history: Review[],
): Promise<Plan[]> {
  const before = event.before;
  if (!before) return [];
  const author = event.pull_request.user.login;
  // Most pushes follow no review on the old head, so the relay runs are read only when needed.
  if (!history.some((review) => review.commitId === before && isReviewer(review.login, author))) {
    return [];
  }
  const runs = await listPages(
    context,
    `/actions/workflows/${RELAY_WORKFLOW}/runs?event=pull_request_review&head_sha=${before}`,
    (answer) => (answer as { workflow_runs: Array<{ created_at: string }> }).workflow_runs,
  );
  const missed = missedReviews(
    author,
    before,
    history,
    runs.map((run) => run.created_at),
    record,
    event.pull_request.updated_at,
  );
  if (missed.length === 0) return [];
  const replies = await burstReplies(
    context,
    missed.filter((review) => review.state === "COMMENTED"),
  );
  return planLateReviews(author, missed, config, replies);
}

// A synchronize event: first the late notes for reviews the relay missed, then the push note. A
// push that kept the change of the pull request, such as a clean rebase, gets no push note.
async function postPush(
  context: GitHubContext,
  dependencies: Dependencies,
  webhook: string,
  config: Config,
  event: PullRequestEvent,
  record: ThreadRecord | undefined,
): Promise<string> {
  const ready = record !== undefined && !event.pull_request.draft;
  const lines: string[] = [];
  let push: Push | undefined;
  if (ready) {
    const history = await listReviews(context);
    let late: Plan[] = [];
    try {
      late = await lateReviewPlans(context, event, record, config, history);
    } catch (error) {
      // The late notes are extra, so a failure to find them must not cost the push note.
      const reason = error instanceof Error ? oneLine(error.message) : "?";
      lines.push(`::warning::Could not look for missed reviews: ${reason}`);
    }
    for (const note of late) {
      if (note.kind !== "note") continue;
      await postToDiscord(dependencies.fetch, webhook, { thread_id: record.id }, note.message);
      lines.push(`Posted a late review note to thread ${record.id}.`);
    }
    // A push that kept the change gets no note, so it needs no commit title or reviewers.
    push = (await pushKeptChange(context.env, dependencies.git, event, lines))
      ? { sha: event.after ?? "", title: "", reviewers: [], sameChange: true }
      : { ...(await pushDetails(context, event, history)), sameChange: false };
  }
  const plan = planPush(event, record, config, push);
  if (plan.kind === "note" && record) {
    await postToDiscord(dependencies.fetch, webhook, { thread_id: record.id }, plan.message);
    lines.push(`Posted to thread ${record.id}.`);
  } else if (plan.kind === "skip") {
    lines.push(plan.reason);
  }
  return lines.join("\n");
}

// Whether `head` merges into `base` without a conflict.
async function mergesCleanly(git: Git, base: string, head: string): Promise<boolean> {
  // --write-tree merges in memory, without a work tree, and runs no code of the pull request.
  const result = await git(["merge-tree", "--write-tree", "--no-messages", base, head]);
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    throw new Error(`git merge-tree failed with ${result.exitCode}: ${oneLine(result.stderr)}`);
  }
  return result.exitCode === 0;
}

async function isAncestor(git: Git, ancestor: string, head: string): Promise<boolean> {
  const result = await git(["merge-base", "--is-ancestor", ancestor, head]);
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    throw new Error(`git merge-base failed with ${result.exitCode}: ${oneLine(result.stderr)}`);
  }
  return result.exitCode === 0;
}

// Compares the pull request head with main before and after the push. A note is due only when the
// push changed the state, so a pull request that already conflicted or was already out of date
// gets no second note.
export async function branchChange(
  git: Git,
  before: string,
  after: string,
  head: string,
): Promise<BranchChange> {
  if (!(await mergesCleanly(git, after, head))) {
    return (await mergesCleanly(git, before, head))
      ? { kind: "conflicted" }
      : { kind: "unchanged", reason: "The branch already conflicted." };
  }
  if (await isAncestor(git, after, head)) {
    return { kind: "unchanged", reason: "The branch already has the new main." };
  }
  if (!(await isAncestor(git, before, head))) {
    return { kind: "unchanged", reason: "The branch was already out of date." };
  }
  return { kind: "outdated" };
}

// The change that `head` makes to `main`: the diff from their merge base, without the index lines
// and the hunk headers. A rebase onto a newer main gives the commits new hashes and moves the hunks
// to other line numbers, but leaves the rest of the diff as it was.
async function changeOf(git: Git, main: string, head: string): Promise<string> {
  const base = await git(["merge-base", main, head]);
  const fork = base.stdout.trim();
  if (base.exitCode !== 0 || !fork) {
    throw new Error(`git merge-base failed with ${base.exitCode}: ${oneLine(base.stderr)}`);
  }
  const diff = await git(["diff", "--no-color", "--no-ext-diff", fork, head]);
  if (diff.exitCode !== 0) {
    throw new Error(`git diff failed with ${diff.exitCode}: ${oneLine(diff.stderr)}`);
  }
  return diff.stdout
    .split("\n")
    .filter((line) => !line.startsWith("index "))
    .map((line) => (line.startsWith("@@") ? "@@" : line))
    .join("\n");
}

// Whether the push from `before` to `after` left the change of the pull request as it was. GitHub
// keeps an approval after such a push, and the reviewers have nothing new to read. A change to
// whitespace counts as a new change. If main changed lines next to the change, the context lines
// differ, and the push counts as a new change.
export async function sameChange(
  git: Git,
  main: string,
  before: string,
  after: string,
): Promise<boolean> {
  return (await changeOf(git, main, before)) === (await changeOf(git, main, after));
}

// Whether a push to the pull request kept its change. The checkout is main, so HEAD is main. When
// git cannot tell, `lines` gets a warning and the push counts as a new change, so that the
// reviewers still hear of it.
async function pushKeptChange(
  env: Record<string, string | undefined>,
  git: Git,
  event: PullRequestEvent,
  lines: string[],
): Promise<boolean> {
  const { before, after } = event;
  if (!before || !after) return false;
  try {
    // A force push leaves the previous head on no ref, but GitHub still serves it by its hash: the
    // old head of PR #156 before its rebase, on no ref since, could still be fetched.
    const fetched = await git(
      ["fetch", "--no-tags", "--quiet", "origin", before, after],
      gitAuth(env),
    );
    if (fetched.exitCode !== 0) {
      throw new Error(`git fetch failed with ${fetched.exitCode}: ${oneLine(fetched.stderr)}`);
    }
    return await sameChange(git, "HEAD", before, after);
  } catch (error) {
    const reason = error instanceof Error ? oneLine(error.message) : "?";
    lines.push(`::warning::Could not compare the push with the previous head: ${reason}`);
    return false;
  }
}

type PushEvent = { before: string; after: string };

// The credentials for git fetch, passed through the environment so they never reach the command
// line or .git/config.
function gitAuth(env: Record<string, string | undefined>): Record<string, string> {
  const token = env.GITHUB_TOKEN;
  if (!token) return {};
  const server = env.GITHUB_SERVER_URL ?? "https://github.com";
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${server}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${btoa(`x-access-token:${token}`)}`,
  };
}

async function mergedPull(context: GitHubContext, sha: string): Promise<MergedPull | undefined> {
  try {
    const pulls = (await github(context, `/commits/${sha}/pulls`)) as Array<{
      number?: unknown;
      merged_at?: unknown;
      user?: User | null;
      base?: { ref?: unknown };
    }>;
    const pull = pulls.find((item) => item.merged_at && item.base?.ref === "main");
    if (typeof pull?.number !== "number" || !pull.user?.login) return undefined;
    return { number: pull.number, login: pull.user.login };
  } catch {
    // The merged pull request only names the cause in the note.
    return undefined;
  }
}

type OpenPull = { number: number; draft: boolean; user: User; requested_reviewers?: User[] };

// One log line for each open pull request into main. `check` handles each ready one and returns
// its line. A pull request that cannot be checked gets a warning line, so that it does not hide
// the notes of the others.
async function checkReadyPulls(
  repository: GitHubContext,
  check: (pull: OpenPull, context: GitHubContext) => Promise<string>,
): Promise<string> {
  const pulls = await listPages(
    repository,
    "/pulls?state=open&base=main",
    (answer) => answer as OpenPull[],
  );
  const lines: string[] = [];
  for (const pull of pulls) {
    const label = `PR #${pull.number}:`;
    if (pull.draft) {
      lines.push(`${label} Draft pull request.`);
      continue;
    }
    try {
      lines.push(`${label} ${await check(pull, { ...repository, number: pull.number })}`);
    } catch (error) {
      const reason = error instanceof Error ? oneLine(error.message) : "?";
      lines.push(`::warning::${label} ${reason}`);
    }
  }
  return lines.length > 0 ? lines.join("\n") : "No open pull request into main.";
}

// Posts the note of `plan` to the post, and returns the log line.
async function postNote(
  dependencies: Dependencies,
  webhook: string,
  record: ThreadRecord,
  plan: Plan,
): Promise<string> {
  if (plan.kind === "skip") return plan.reason;
  if (plan.kind !== "note") throw new Error(`A ${plan.kind} plan has no note to post.`);
  await postToDiscord(dependencies.fetch, webhook, { thread_id: record.id }, plan.message);
  return `Posted to thread ${record.id}.`;
}

// A push to main: each open, ready pull request with a post gets a note when the push made it
// conflict. The workflow runs from main, so it also runs while a branch conflicts.
async function postMainPush(
  env: Record<string, string | undefined>,
  dependencies: Dependencies,
  webhook: string,
  config: Config,
  event: PushEvent,
): Promise<string> {
  const { before, after } = event;
  if (!before || /^0+$/.test(before)) return "The push has no earlier main to compare with.";
  const repository: GitHubContext = { env, fetch: dependencies.fetch, number: 0 };
  const merged = await mergedPull(repository, after);
  return checkReadyPulls(repository, async (pull, context) => {
    const record = await findRecord(context);
    if (!record) return "No post for this pull request.";
    const head = `refs/discord/pr-${pull.number}`;
    const fetched = await dependencies.git(
      ["fetch", "--no-tags", "--quiet", "origin", `+refs/pull/${pull.number}/head:${head}`],
      gitAuth(env),
    );
    if (fetched.exitCode !== 0) {
      throw new Error(`git fetch failed with ${fetched.exitCode}: ${oneLine(fetched.stderr)}`);
    }
    const change = await branchChange(dependencies.git, before, after, head);
    const plan = planMainPush(pull.user.login, change, merged, after, config);
    return postNote(dependencies, webhook, record, plan);
  });
}

type TimelineItem = {
  event?: unknown;
  created_at?: unknown;
  requested_reviewer?: User | null;
};

async function listTimeline(context: GitHubContext): Promise<TimelineEvent[]> {
  const items = await listPages(
    context,
    `/issues/${context.number}/timeline`,
    (answer) => answer as TimelineItem[],
  );
  const events: TimelineEvent[] = [];
  for (const item of items) {
    if (typeof item.event !== "string" || typeof item.created_at !== "string") continue;
    const event: TimelineEvent = { event: item.event, createdAt: item.created_at };
    if (item.requested_reviewer?.login) event.reviewer = item.requested_reviewer.login;
    events.push(event);
  }
  return events;
}

// The hourly run, or a run by hand: each open, ready pull request with a post gets one note that
// mentions the requested reviewers who are late, as `mode` selects them. GitHub drops a reviewer
// from requested_reviewers when they review and adds them again on a new request, so the list
// holds only the reviews still owed. Team requests are in requested_teams and are not read. The
// post is looked up only when a reminder is due, because most hourly runs have nothing to send.
async function postReminders(
  env: Record<string, string | undefined>,
  dependencies: Dependencies,
  webhook: string,
  config: Config,
  mode: "due" | "all",
): Promise<string> {
  const repository: GitHubContext = { env, fetch: dependencies.fetch, number: 0 };
  return checkReadyPulls(repository, async (pull, context) => {
    const pending = (pull.requested_reviewers ?? [])
      .map((reviewer) => reviewer.login)
      .filter((login) => isReviewer(login, pull.user.login));
    if (pending.length === 0) return "No pending reviewer.";
    const waiting = waitingSince(pending, await listTimeline(context));
    const plan = planReminder(waiting, config, dependencies.now(), mode);
    if (plan.kind === "skip") return plan.reason;
    const record = await findRecord(context);
    if (!record) return "No post for this pull request.";
    return postNote(dependencies, webhook, record, plan);
  });
}

type WorkflowRunEvent = { workflow_run: { id: number } };

// The relay workflow ran with the pull request's code, so only the pull request number and the
// review ID come from its artifact. The review itself is read back from GitHub.
async function postReview(
  env: Record<string, string | undefined>,
  dependencies: Dependencies,
  webhook: string,
  config: Config,
  event: WorkflowRunEvent,
): Promise<string> {
  const repository: GitHubContext = { env, fetch: dependencies.fetch, number: 0 };
  const { artifacts } = (await github(
    repository,
    `/actions/runs/${event.workflow_run.id}/artifacts`,
  )) as { artifacts: Artifact[] };
  const artifact = artifacts.find((candidate) => candidate.name === RELAY_ARTIFACT);
  if (artifact === undefined) return "The relay run left no review.";
  const relayed = JSON.parse(await downloadArtifact(repository, artifact.id)) as {
    pull_request?: { number?: unknown };
    review?: { id?: unknown };
  };
  const number = relayed.pull_request?.number;
  const reviewId = relayed.review?.id;
  if (!Number.isInteger(number) || !Number.isInteger(reviewId)) {
    throw new Error("The relayed review has no pull request number or review ID.");
  }

  const context: GitHubContext = { ...repository, number: number as number };
  const pr = (await github(context, `/pulls/${number}`)) as { base: { ref: string }; user: User };
  if (pr.base.ref !== "main") return "The pull request does not target main.";
  const history = await listReviews(context);
  const review = history.find((candidate) => candidate.id === reviewId);
  if (review === undefined) return "The review is not on the pull request.";
  const record = await findRecord(context);
  const first = planReview(pr.user.login, review, history, record, config);
  if (first.kind === "skip") return first.reason;
  // Only a review that gets a note pays for reading the comments of its burst.
  const replies = await burstReplies(context, reviewBurst(review, history) ?? []);
  const plan = planReview(pr.user.login, review, history, record, config, replies);
  if (plan.kind !== "note" || !record) return "Nothing to post.";
  await postToDiscord(dependencies.fetch, webhook, { thread_id: record.id }, plan.message);
  return `Posted to thread ${record.id}.`;
}

// The workflow's next step uploads the written file as the pull request's artifact.
async function saveRecord(
  output: string,
  temp: string,
  number: number,
  record: ThreadRecord,
): Promise<void> {
  const directory = join(temp, "discord-thread");
  await mkdir(directory, { recursive: true });
  const path = join(directory, RECORD_FILE);
  await writeFile(path, JSON.stringify(record));
  await appendFile(output, `artifact-name=${artifactName(number)}\nrecord-path=${path}\n`);
}

class DiscordError extends Error {
  readonly status: number;

  constructor(status: number) {
    // The webhook URL carries its token, so errors report the status only.
    super(`Discord webhook failed with ${status}.`);
    this.status = status;
  }
}

async function postToDiscord(
  fetchImpl: Fetch,
  webhook: string,
  query: Record<string, string>,
  payload: DiscordMessage,
): Promise<unknown> {
  const url = new URL(webhook);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const response = await fetchImpl(url.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...payload, username: WEBHOOK_USERNAME }),
  });
  if (!response.ok) throw new DiscordError(response.status);
  return response.status === 204 ? undefined : response.json();
}

// A webhook cannot archive a thread, so this step needs a bot with the Manage Threads permission.
// The post is archived but not locked: Discord unarchives it when a later note arrives through the
// webhook, for example after a reopen. A failure leaves the post open and only warns, because the
// note itself already reached the post.
async function archivePost(
  fetchImpl: Fetch,
  token: string | undefined,
  id: string,
): Promise<string> {
  if (!token?.trim()) return "DISCORD_BOT_TOKEN is not set, so the post stays open.";
  const headers = {
    Authorization: `Bot ${token.trim()}`,
    "Content-Type": "application/json",
    "User-Agent": DISCORD_USER_AGENT,
  };
  const response = await fetchImpl(`${DISCORD_API}/channels/${id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ archived: true }),
  });
  // The token is never part of the message.
  if (!response.ok) {
    const detail = await discordErrorDetail(response);
    const warning = `::warning::Discord did not close post ${id}: ${response.status}${detail}.`;
    return [warning, ...(await diagnoseBot(fetchImpl, headers, id))].join("\n");
  }
  return `Closed post ${id}.`;
}

// After a refused close, the log names the bot that the token belongs to, the servers that bot is
// in, and whether it can read the post. A wrong token and a missing permission give the same 403,
// and these lines tell them apart. Each answer is read on its own, so one failure hides nothing.
async function diagnoseBot(
  fetchImpl: Fetch,
  headers: Record<string, string>,
  id: string,
): Promise<string[]> {
  const get = async (path: string): Promise<{ response: Response; body: unknown }> => {
    const response = await fetchImpl(`${DISCORD_API}${path}`, { headers });
    if (!response.ok) return { response, body: undefined };
    return { response, body: await response.json() };
  };
  const failed = async (what: string, response: Response) =>
    `Discord did not tell ${what}: ${response.status}${await discordErrorDetail(response)}.`;

  const lines: string[] = [];
  try {
    const me = await get("/users/@me");
    const bot = me.body as { id?: unknown; username?: unknown } | undefined;
    lines.push(
      bot
        ? `The token belongs to bot ${oneLine(bot.username)} (${oneLine(bot.id)}).`
        : await failed("which bot the token belongs to", me.response),
    );

    const guilds = await get("/users/@me/guilds");
    if (Array.isArray(guilds.body)) {
      const names = guilds.body.map((guild: { name?: unknown; id?: unknown }) => {
        return `${oneLine(guild.name)} (${oneLine(guild.id)})`;
      });
      lines.push(
        names.length > 0 ? `The bot is in: ${names.join(", ")}.` : "The bot is in no server.",
      );
    } else {
      lines.push(await failed("which servers the bot is in", guilds.response));
    }

    const post = await get(`/channels/${id}`);
    const thread = post.body as { parent_id?: unknown; guild_id?: unknown } | undefined;
    lines.push(
      thread
        ? `The bot can read post ${id} in channel ${oneLine(thread.parent_id)} of server ${oneLine(thread.guild_id)}.`
        : await failed(`whether the bot can read post ${id}`, post.response),
    );
  } catch (error) {
    lines.push(`Discord did not answer: ${error instanceof Error ? oneLine(error.message) : "?"}.`);
  }
  return lines;
}

// Values from Discord go into the log, so each one stays a short single line.
function oneLine(value: unknown): string {
  return String(value ?? "?")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
}

// Discord answers one HTTP status for many causes, and its JSON error code tells them apart: for
// example 50001 when the bot cannot see the channel, 50013 when it lacks a permission. The message
// is cut to one short line, because it ends up in a workflow command.
async function discordErrorDetail(response: Response): Promise<string> {
  try {
    const { code, message } = (await response.json()) as { code?: unknown; message?: unknown };
    if (typeof code !== "number") return "";
    const text =
      typeof message === "string" ? message.replace(/\s+/g, " ").trim().slice(0, 100) : "";
    return text ? `, code ${code} (${text})` : `, code ${code}`;
  } catch {
    return "";
  }
}

async function createPost(
  fetchImpl: Fetch,
  webhook: string,
  message: DiscordMessage,
): Promise<{ created: unknown; untagged: boolean }> {
  try {
    return {
      created: await postToDiscord(fetchImpl, webhook, { wait: "true" }, message),
      untagged: false,
    };
  } catch (error) {
    // A wrong or deleted forum tag makes Discord reject the post; the post still matters more
    // than the tag, so create it untagged.
    if (!(error instanceof DiscordError) || error.status !== 400 || !message.applied_tags) {
      throw error;
    }
    const untagged = { ...message, applied_tags: undefined };
    return {
      created: await postToDiscord(fetchImpl, webhook, { wait: "true" }, untagged),
      untagged: true,
    };
  }
}

export async function run(
  env: Record<string, string | undefined>,
  dependencies: Dependencies = defaults,
): Promise<string> {
  const webhook = env.DISCORD_WEBHOOK_URL;
  if (!webhook) return "DISCORD_WEBHOOK_URL is not set; skipping.";
  if (!env.GITHUB_EVENT_PATH) throw new Error("GITHUB_EVENT_PATH is not set.");

  const payload: unknown = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, "utf8"));
  const config: Config = {
    userIds: parseUserIds(env.DISCORD_USER_IDS),
    tagId: env.DISCORD_FORUM_TAG_ID?.trim() || undefined,
  };
  if (env.GITHUB_EVENT_NAME === "workflow_run") {
    return postReview(env, dependencies, webhook, config, payload as WorkflowRunEvent);
  }
  if (env.GITHUB_EVENT_NAME === "push") {
    return postMainPush(env, dependencies, webhook, config, payload as PushEvent);
  }
  if (env.GITHUB_EVENT_NAME === "schedule" || env.GITHUB_EVENT_NAME === "workflow_dispatch") {
    const mode = env.GITHUB_EVENT_NAME === "schedule" ? "due" : "all";
    return postReminders(env, dependencies, webhook, config, mode);
  }

  const event = payload as PullRequestEvent;
  const context: GitHubContext = { env, fetch: dependencies.fetch, number: event.number };

  let record = await findRecord(context);
  if (!record && event.action === "review_requested" && !event.pull_request.draft) {
    for (let waited = 0; !record && waited < RECORD_WAIT_MS; waited += RECORD_POLL_MS) {
      await dependencies.sleep(RECORD_POLL_MS);
      record = await findRecord(context);
    }
  }

  if (event.action === "synchronize") {
    return postPush(context, dependencies, webhook, config, event, record);
  }
  const plan = planEvent(event, record, config, dependencies.now());
  if (plan.kind === "skip") return plan.reason;
  if (plan.kind === "note" && record) {
    await postToDiscord(dependencies.fetch, webhook, { thread_id: record.id }, plan.message);
    const posted = `Posted to thread ${record.id}.`;
    if (!plan.archive) return posted;
    // A ::warning:: line must start its own line to become an annotation.
    return `${posted}\n${await archivePost(dependencies.fetch, env.DISCORD_BOT_TOKEN, record.id)}`;
  }
  if (plan.kind === "create") {
    // Without these the thread ID could not be saved, and a later event would post a second time.
    const { GITHUB_OUTPUT: output, RUNNER_TEMP: temp } = env;
    if (!output || !temp) {
      throw new Error("GITHUB_OUTPUT and RUNNER_TEMP must be set to save the post's thread ID.");
    }
    const { created, untagged } = await createPost(dependencies.fetch, webhook, plan.message);
    const id = (created as { channel_id?: string } | undefined)?.channel_id;
    if (id === undefined) throw new Error("Discord did not return the new post's thread ID.");
    await saveRecord(output, temp, event.number, {
      id,
      mentioned: plan.mentioned,
      createdAt: new Date(dependencies.now()).toISOString(),
    });
    // A ::warning:: line becomes an annotation on the workflow run, so a bad tag gets noticed.
    return untagged
      ? `::warning::Created post ${id} without the forum tag: Discord rejected DISCORD_FORUM_TAG_ID.`
      : `Created post ${id}.`;
  }
  return "Nothing to post.";
}

if (import.meta.main) {
  try {
    console.log(await run(process.env));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
