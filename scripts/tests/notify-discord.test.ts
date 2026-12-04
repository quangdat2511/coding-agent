import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import {
  type BranchChange,
  branchChange,
  type Config,
  type Dependencies,
  dueThisHour,
  type Git,
  type GitResult,
  missedReviews,
  type PullRequestEvent,
  parseRecord,
  parseUserIds,
  planEvent,
  planLateReviews,
  planMainPush,
  planPush,
  planReminder,
  planReview,
  type Replies,
  type Review,
  readZipEntry,
  reviewBurst,
  run,
  SCHEDULE_MINUTE,
  sameChange,
  scheduledHour,
  type ThreadRecord,
  type TimelineEvent,
  waitingSince,
} from "../notify-discord.ts";

const NOW = Date.parse("2026-11-02T10:00:00Z");
const config: Config = { userIds: { alice: "111", bob: "222" } };

function event(overrides: Partial<PullRequestEvent> = {}, draft = false): PullRequestEvent {
  return {
    action: "opened",
    number: 7,
    pull_request: {
      title: "CDA-1 feat: add login",
      html_url: "https://github.com/acme/repo/pull/7",
      draft,
      merged: false,
      user: { login: "Alice" },
      requested_reviewers: [{ login: "bob" }, { login: "carol" }],
    },
    ...overrides,
  };
}

function record(overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: "999",
    mentioned: ["alice", "bob", "carol"],
    createdAt: new Date(NOW).toISOString(),
    ...overrides,
  };
}

// The comment marker that posts created before the artifact kept on their pull request.
function marker(value: ThreadRecord): string {
  return `<!-- discord-thread: ${JSON.stringify(value)} -->`;
}

// A one-file zip as upload-artifact makes it. A streamed entry leaves its sizes out of the local
// header and writes them in a data descriptor after the data, as zip streaming libraries do.
function zip(content: string, method: 0 | 8, streamed = false): Uint8Array {
  const name = new TextEncoder().encode("discord-thread.json");
  const raw = new TextEncoder().encode(content);
  const data = method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw;
  const descriptor = new Uint8Array(streamed ? 16 : 0);

  const local = new DataView(new ArrayBuffer(30));
  local.setUint32(0, 0x04034b50, true);
  local.setUint16(6, streamed ? 0x08 : 0, true);
  local.setUint16(8, method, true);
  local.setUint32(18, streamed ? 0 : data.length, true);
  local.setUint32(22, streamed ? 0 : raw.length, true);
  local.setUint16(26, name.length, true);

  const central = new DataView(new ArrayBuffer(46));
  central.setUint32(0, 0x02014b50, true);
  central.setUint16(10, method, true);
  central.setUint32(20, data.length, true);
  central.setUint32(24, raw.length, true);
  central.setUint16(28, name.length, true);

  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, 1, true);
  end.setUint16(10, 1, true);
  end.setUint32(12, 46 + name.length, true);
  end.setUint32(16, 30 + name.length + data.length + descriptor.length, true);

  const parts = [
    new Uint8Array(local.buffer),
    name,
    data,
    descriptor,
    new Uint8Array(central.buffer),
    name,
    new Uint8Array(end.buffer),
  ];
  const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

describe("parseUserIds", () => {
  it("maps lowercased GitHub logins to Discord user IDs", () => {
    expect(parseUserIds('{"Alice":"111"}')).toEqual({ alice: "111" });
    expect(parseUserIds(undefined)).toEqual({});
    expect(parseUserIds("  ")).toEqual({});
  });

  it("rejects anything but an object of numeric IDs", () => {
    expect(() => parseUserIds("[]")).toThrow("JSON object");
    expect(() => parseUserIds('{"alice":"@alice"}')).toThrow("alice");
  });
});

describe("thread record marker", () => {
  it("is read from an older post's comment body", () => {
    expect(parseRecord(`Đã tạo post.\n\n${marker(record())}`)).toEqual(record());
  });

  it("ignores a missing or malformed marker", () => {
    expect(parseRecord("no marker")).toBeUndefined();
    expect(parseRecord('<!-- discord-thread: {"id":"abc"} -->')).toBeUndefined();
    expect(parseRecord("<!-- discord-thread: {not json} -->")).toBeUndefined();
  });
});

describe("readZipEntry", () => {
  it("reads stored, deflated, and streamed entries", () => {
    const json = JSON.stringify(record());
    expect(readZipEntry(zip(json, 0))).toBe(json);
    expect(readZipEntry(zip(json, 8))).toBe(json);
    expect(readZipEntry(zip(json, 8, true))).toBe(json);
  });

  it("rejects bytes that are not a zip", () => {
    expect(() => readZipEntry(new TextEncoder().encode("not a zip at all, honestly"))).toThrow(
      "not a zip",
    );
  });
});

describe("planEvent", () => {
  it("creates a post that mentions the author and the requested reviewers", () => {
    const plan = planEvent(event(), undefined, { ...config, tagId: "555" }, NOW);
    expect(plan.kind).toBe("create");
    if (plan.kind !== "create") return;
    expect(plan.message.thread_name).toBe("CDA-1 feat: add login");
    expect(plan.message.content).toContain("<https://github.com/acme/repo/pull/7>");
    expect(plan.message.content).toContain("Chủ PR: <@111>");
    expect(plan.message.content).toContain("Reviewer: <@222>, @carol");
    expect(plan.message.allowed_mentions).toEqual({ parse: [], users: ["111", "222"] });
    expect(plan.message.applied_tags).toEqual(["555"]);
    expect(plan.mentioned).toEqual(["alice", "bob", "carol"]);
  });

  it("leaves the tag out when none is configured and shortens long titles", () => {
    const long = event();
    long.pull_request.title = "x".repeat(150);
    const plan = planEvent(long, undefined, config, NOW);
    if (plan.kind !== "create") throw new Error(`expected create, got ${plan.kind}`);
    expect(plan.message.applied_tags).toBeUndefined();
    expect(plan.message.thread_name).toHaveLength(100);
    expect(plan.message.thread_name?.endsWith("…")).toBe(true);
  });

  it("skips drafts and pull requests that already have a post", () => {
    expect(planEvent(event({}, true), undefined, config, NOW).kind).toBe("skip");
    expect(planEvent(event(), record(), config, NOW).kind).toBe("skip");
  });

  it("creates the post when a draft becomes ready, and notes a second ready", () => {
    const ready = event({ action: "ready_for_review" });
    expect(planEvent(ready, undefined, config, NOW).kind).toBe("create");
    const again = planEvent(ready, record(), config, NOW);
    expect(again.kind).toBe("note");
    if (again.kind !== "note") return;
    expect(again.message.content).toBe("PR đã sẵn sàng review lại. Reviewer: <@222>, @carol");
    expect(again.message.thread_name).toBeUndefined();
  });

  it("mentions a reviewer requested after the post was created", () => {
    const requested = event({ action: "review_requested", requested_reviewer: { login: "Bob" } });
    expect(planEvent(requested, record(), config, NOW + 30_000).kind).toBe("skip");

    const later = planEvent(requested, record(), config, NOW + 10 * 60_000);
    expect(later.kind).toBe("note");
    if (later.kind !== "note") return;
    expect(later.message.content).toBe("<@222> được request review.");
    expect(later.message.allowed_mentions.users).toEqual(["222"]);

    const newcomer = planEvent(requested, record({ mentioned: ["alice"] }), config, NOW + 30_000);
    expect(newcomer.kind).toBe("note");
  });

  it("skips review requests without a post, on drafts, or for teams", () => {
    const requested = event({ action: "review_requested", requested_reviewer: { login: "bob" } });
    expect(planEvent(requested, undefined, config, NOW).kind).toBe("skip");
    const draft = event({ action: "review_requested", requested_reviewer: { login: "bob" } }, true);
    expect(planEvent(draft, record(), config, NOW).kind).toBe("skip");
    expect(planEvent(event({ action: "review_requested" }), record(), config, NOW).kind).toBe(
      "skip",
    );
  });

  it("notes a pull request going back to draft without pinging anyone", () => {
    const draft = event({ action: "converted_to_draft" }, true);
    const plan = planEvent(draft, record(), config, NOW);
    if (plan.kind !== "note") throw new Error(`expected note, got ${plan.kind}`);
    expect(plan.message.content).toBe("PR đã chuyển về Draft, tạm dừng review.");
    expect(plan.message.allowed_mentions.users).toEqual([]);
    expect(plan.archive).toBeUndefined();
    expect(planEvent(draft, undefined, config, NOW).kind).toBe("skip");
  });

  it("notes a merge or a close in the existing post", () => {
    const merged = event({ action: "closed" });
    merged.pull_request.merged = true;
    const plan = planEvent(merged, record(), config, NOW);
    if (plan.kind !== "note") throw new Error(`expected note, got ${plan.kind}`);
    expect(plan.message.content).toBe("PR đã được merge vào `main`.");

    expect(plan.archive).toBe(true);

    const closed = planEvent(event({ action: "closed" }), record(), config, NOW);
    if (closed.kind !== "note") throw new Error(`expected note, got ${closed.kind}`);
    expect(closed.message.content).toBe("PR đã đóng, không merge.");
    expect(closed.archive).toBe(true);
    expect(planEvent(event({ action: "closed" }), undefined, config, NOW).kind).toBe("skip");
  });
});

describe("planPush", () => {
  const push = {
    sha: "abcdef1234567890",
    title: "fix the summary",
    reviewers: ["bob", "carol"],
    sameChange: false,
  };

  it("notes the head commit and pings the reviewers", () => {
    const plan = planPush(event({ action: "synchronize" }), record(), config, push);
    if (plan.kind !== "note") throw new Error(`expected note, got ${plan.kind}`);
    expect(plan.message.content).toBe(
      "Chủ PR vừa push code mới: `abcdef1` fix the summary\nReviewer: <@222>, @carol",
    );
    expect(plan.message.allowed_mentions.users).toEqual(["222"]);
  });

  it("skips drafts, pull requests without a post, and missing details", () => {
    expect(planPush(event({ action: "synchronize" }, true), record(), config, push).kind).toBe(
      "skip",
    );
    expect(planPush(event({ action: "synchronize" }), undefined, config, push).kind).toBe("skip");
    expect(planPush(event({ action: "synchronize" }), record(), config, undefined).kind).toBe(
      "skip",
    );
  });

  it("skips a push that left the change as it was, because the reviewers have nothing new", () => {
    const rebased = { ...push, sameChange: true };
    expect(planPush(event({ action: "synchronize" }), record(), config, rebased)).toEqual({
      kind: "skip",
      reason: "The push left the change of the pull request as it was.",
    });
  });
});

// A review submitted `minutes` after NOW.
function review(id: number, state: string, login: string, minutes = 0): Review {
  return { id, state, login, submittedAt: new Date(NOW + minutes * 60 * 1000).toISOString() };
}

function noteFor(subject: Review, history: Review[] = [subject], replies: Replies = {}): string {
  const plan = planReview("Alice", subject, history, record(), config, replies);
  if (plan.kind !== "note") throw new Error(`expected note, got ${plan.kind}`);
  return plan.message.content;
}

// The IDs of the reviews in a burst.
function burstIds(subject: Review, history: Review[]): number[] | undefined {
  return reviewBurst(subject, history)?.map((item) => item.id);
}

describe("reviewBurst", () => {
  it("collects the comments that came less than three minutes apart", () => {
    const history = [
      review(1, "COMMENTED", "bob", 0),
      review(2, "COMMENTED", "bob", 4),
      review(3, "COMMENTED", "Bob", 6),
      review(4, "COMMENTED", "carol", 7),
      review(5, "COMMENTED", "bob", 8),
    ];
    expect(burstIds(review(5, "COMMENTED", "bob", 8), history)).toEqual([2, 3, 5]);
    expect(burstIds(review(1, "COMMENTED", "bob", 0), history)).toEqual([1]);
  });

  it("leaves a comment to the newer review from the same reviewer", () => {
    const history = [review(1, "COMMENTED", "bob", 0), review(2, "APPROVED", "bob", 2)];
    expect(burstIds(review(1, "COMMENTED", "bob", 0), history)).toBeUndefined();
    expect(burstIds(review(2, "APPROVED", "bob", 2), history)).toEqual([1]);
  });

  it("stops at an earlier verdict, which was already reported", () => {
    const history = [
      review(1, "COMMENTED", "bob", 0),
      review(2, "CHANGES_REQUESTED", "bob", 1),
      review(3, "COMMENTED", "bob", 2),
    ];
    expect(burstIds(review(3, "COMMENTED", "bob", 2), history)).toEqual([3]);
  });

  it("reports a review it cannot find on its own", () => {
    expect(burstIds(review(9, "COMMENTED", "bob"), [])).toEqual([9]);
    expect(burstIds(review(9, "APPROVED", "bob"), [])).toEqual([]);
  });
});

describe("planReview", () => {
  it("names the verdict and pings only the author", () => {
    const approved = planReview("Alice", review(1, "APPROVED", "bob"), [], record(), config);
    if (approved.kind !== "note") throw new Error(`expected note, got ${approved.kind}`);
    expect(approved.message.content).toBe("<@222> đã approve. <@111>");
    expect(approved.message.allowed_mentions.users).toEqual(["111"]);

    expect(noteFor(review(2, "CHANGES_REQUESTED", "carol"))).toBe("@carol yêu cầu sửa. <@111>");
    expect(noteFor(review(3, "COMMENTED", "bob"))).toBe("<@222> đã comment review. <@111>");
  });

  it("counts a burst of comments in one note", () => {
    const history = [1, 2, 3].map((minute) => review(minute, "COMMENTED", "bob", minute));
    expect(noteFor(review(3, "COMMENTED", "bob", 3), history)).toBe(
      "<@222> đã comment review (3 lần). <@111>",
    );
    const approved = review(4, "APPROVED", "bob", 4);
    expect(noteFor(approved, [...history, approved])).toBe(
      "<@222> đã approve, kèm 3 lần comment. <@111>",
    );
  });

  it("counts replies in existing threads apart from new comments", () => {
    // Reviews 1 to 3 answer old threads, as when the reviewer replies "fixed" and resolves them.
    const history = [1, 2, 3, 4].map((minute) => review(minute, "COMMENTED", "bob", minute));
    const replies: Replies = { 1: [101], 2: [102], 3: [102, 103], 4: [] };
    const last = review(4, "COMMENTED", "bob", 4);
    expect(noteFor(last, history, replies)).toBe(
      "<@222> đã comment review, trả lời 3 thread. <@111>",
    );
    expect(noteFor(review(3, "COMMENTED", "bob", 3), history.slice(0, 3), replies)).toBe(
      "<@222> đã trả lời 3 thread. <@111>",
    );
    const approved = review(5, "APPROVED", "bob", 5);
    expect(noteFor(approved, [...history, approved], replies)).toBe(
      "<@222> đã approve, kèm 1 lần comment, trả lời 3 thread. <@111>",
    );
  });

  it("counts a review with a body as a new comment even when it also replies", () => {
    const withBody = { ...review(1, "COMMENTED", "bob"), body: "Nhìn chung ổn." };
    expect(noteFor(withBody, [withBody], { 1: [101] })).toBe("<@222> đã comment review. <@111>");
  });

  it("skips the author's own replies, bots, dismissed reviews, missing posts, and older comments", () => {
    const skipped = (subject: Review, found = record(), history = [subject]) =>
      planReview("Alice", subject, history, found, config).kind;
    expect(skipped(review(1, "COMMENTED", "alice"))).toBe("skip");
    expect(skipped(review(2, "COMMENTED", "copilot[bot]"))).toBe("skip");
    expect(skipped(review(3, "DISMISSED", "bob"))).toBe("skip");
    const approved = review(4, "APPROVED", "bob");
    expect(planReview("Alice", approved, [approved], undefined, config).kind).toBe("skip");
    const older = review(5, "COMMENTED", "bob", 0);
    expect(skipped(older, record(), [older, review(6, "COMMENTED", "bob", 1)])).toBe("skip");
  });
});

const LATE = "(báo trễ vì lúc đó PR đang conflict với `main`)";
const OLD_HEAD = "0123456789abcdef";

// A review of the head commit OLD_HEAD, submitted `seconds` after NOW.
function onOldHead(id: number, state: string, login: string, seconds: number): Review {
  const submittedAt = new Date(NOW + seconds * 1000).toISOString();
  return { id, state, login, submittedAt, commitId: OLD_HEAD };
}

function at(seconds: number): string {
  return new Date(NOW + seconds * 1000).toISOString();
}

describe("missedReviews", () => {
  it("returns the reviews on the old head that no relay run reported", () => {
    const history = [
      onOldHead(1, "CHANGES_REQUESTED", "bob", 60),
      onOldHead(2, "APPROVED", "carol", 120),
      { ...onOldHead(3, "APPROVED", "dave", 180), commitId: "other" },
    ];
    const missed = missedReviews("Alice", OLD_HEAD, history, [at(123)], record());
    expect(missed.map((review) => review.id)).toEqual([1]);
  });

  it("gives each relay run to one review only, including the author's own replies", () => {
    // The author's reply got the only run, so the reviewer's comment 30 seconds later was missed.
    const history = [onOldHead(1, "COMMENTED", "alice", 0), onOldHead(2, "COMMENTED", "bob", 30)];
    const missed = missedReviews("Alice", OLD_HEAD, history, [at(3)], record());
    expect(missed.map((review) => review.id)).toEqual([2]);
  });

  it("misses nothing when comments seconds apart each got a run", () => {
    const history = [0, 2, 4].map((second) => onOldHead(second, "COMMENTED", "bob", second));
    expect(missedReviews("Alice", OLD_HEAD, history, [at(3), at(5), at(7)], record())).toEqual([]);
  });

  it("ignores runs far from the review, and reviews by bots, the author, or before the post", () => {
    const history = [
      onOldHead(1, "APPROVED", "bob", 0),
      onOldHead(2, "COMMENTED", "copilot[bot]", 10),
      onOldHead(3, "COMMENTED", "alice", 20),
      onOldHead(4, "APPROVED", "carol", -60),
      onOldHead(5, "DISMISSED", "dave", 30),
    ];
    const missed = missedReviews("Alice", OLD_HEAD, history, [at(-3600)], record());
    expect(missed.map((review) => review.id)).toEqual([1]);
  });

  it("leaves out a review submitted after the push, which the relay reports under the new head", () => {
    const history = [onOldHead(1, "APPROVED", "bob", 0), onOldHead(2, "APPROVED", "carol", 90)];
    const missed = missedReviews("Alice", OLD_HEAD, history, [], record(), at(60));
    expect(missed.map((review) => review.id)).toEqual([1]);
  });
});

describe("planLateReviews", () => {
  function contents(missed: Review[], replies: Replies = {}): string[] {
    return planLateReviews("Alice", missed, config, replies).map((plan) => {
      if (plan.kind !== "note") throw new Error(`expected note, got ${plan.kind}`);
      expect(plan.message.allowed_mentions.users).toEqual(["111"]);
      return plan.message.content;
    });
  }

  it("writes one note per reviewer with the latest verdict and the comment count", () => {
    expect(
      contents([
        onOldHead(1, "COMMENTED", "bob", 0),
        onOldHead(2, "COMMENTED", "carol", 10),
        onOldHead(3, "COMMENTED", "Bob", 20),
        onOldHead(4, "CHANGES_REQUESTED", "bob", 30),
      ]),
    ).toEqual([
      `<@222> yêu cầu sửa, kèm 2 lần comment ${LATE}. <@111>`,
      `@carol đã comment review ${LATE}. <@111>`,
    ]);
  });

  it("keeps the later verdict and counts thread replies apart", () => {
    const missed = [
      onOldHead(1, "CHANGES_REQUESTED", "bob", 0),
      onOldHead(2, "COMMENTED", "bob", 10),
      onOldHead(3, "APPROVED", "bob", 20),
    ];
    expect(contents(missed, { 2: [701] })).toEqual([
      `<@222> đã approve, kèm trả lời 1 thread ${LATE}. <@111>`,
    ]);
  });
});

describe("planMainPush", () => {
  const AFTER = "abcdef1234567890";
  const merged = { number: 98, login: "bob" };
  const conflict: BranchChange = { kind: "conflicted" };

  it("mentions the author of a pull request that now conflicts", () => {
    const plan = planMainPush("Alice", conflict, merged, AFTER, config);
    if (plan.kind !== "note") throw new Error(`expected note, got ${plan.kind}`);
    expect(plan.message.content).toBe(
      [
        "<@111> PR đang conflict với `main` sau khi #98 của <@222> được merge.",
        "Khi còn conflict, GitHub không chạy CI và không báo review mới vào post này. Rebase lên `main` để gỡ conflict. Review trong lúc conflict sẽ được báo bù ở lần push sau.",
      ].join("\n"),
    );
    expect(plan.message.allowed_mentions.users).toEqual(["111"]);
  });

  it("names the commit when no pull request was merged", () => {
    const plan = planMainPush("Alice", conflict, undefined, AFTER, config);
    if (plan.kind !== "note") throw new Error(`expected note, got ${plan.kind}`);
    const [first] = plan.message.content.split("\n");
    expect(first).toBe("<@111> PR đang conflict với `main` sau commit `abcdef1` mới trên `main`.");
  });

  it("skips a branch that is only out of date, because GitHub shows that itself", () => {
    expect(planMainPush("Alice", { kind: "outdated" }, merged, AFTER, config)).toEqual({
      kind: "skip",
      reason: "The branch is out of date, which GitHub shows itself.",
    });
  });

  it("skips a branch that the push did not change", () => {
    const unchanged: BranchChange = { kind: "unchanged", reason: "The branch already conflicted." };
    expect(planMainPush("Alice", unchanged, merged, AFTER, config)).toEqual({
      kind: "skip",
      reason: "The branch already conflicted.",
    });
  });
});

describe("branchChange and sameChange", () => {
  let directory = "";

  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = "";
  });

  // git in a fresh repository, without the user's configuration.
  function gitIn(cwd: string): Git {
    return async (args, env = {}) => {
      const child = Bun.spawn(["git", "-c", "commit.gpgsign=false", ...args], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: join(cwd, "no-global-config"),
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
          ...env,
        },
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { exitCode, stdout, stderr };
    };
  }

  it("tells a new conflict and a new lag apart from the earlier state", async () => {
    directory = await mkdtemp(join(tmpdir(), "notify-discord-git-"));
    const git = gitIn(directory);
    const commit = async (file: string, content: string): Promise<string> => {
      await writeFile(join(directory, file), content);
      await git(["add", "-A"]);
      const committed = await git(["commit", "-q", "-m", `change ${file}`]);
      if (committed.exitCode !== 0) throw new Error(committed.stderr);
      return (await git(["rev-parse", "HEAD"])).stdout.trim();
    };

    await git(["init", "-q", "-b", "main"]);
    const base = await commit("a.txt", "base\n");
    const m1 = await commit("c.txt", "one\n");
    const m2 = await commit("d.txt", "two\n");
    const m3 = await commit("a.txt", "main\n");
    const m4 = await commit("e.txt", "four\n");
    await git(["switch", "-q", "-c", "feature", base]);
    const feature = await commit("a.txt", "feature\n");
    await git(["switch", "-q", "-c", "fresh", m1]);
    const fresh = await commit("f.txt", "fresh\n");

    expect(await branchChange(git, base, m1, feature)).toEqual({ kind: "outdated" });
    expect(await branchChange(git, m1, m2, feature)).toEqual({
      kind: "unchanged",
      reason: "The branch was already out of date.",
    });
    expect(await branchChange(git, m2, m3, feature)).toEqual({
      kind: "conflicted",
    });
    expect(await branchChange(git, m3, m4, feature)).toEqual({
      kind: "unchanged",
      reason: "The branch already conflicted.",
    });
    expect(await branchChange(git, base, m1, fresh)).toEqual({
      kind: "unchanged",
      reason: "The branch already has the new main.",
    });
    // About 25 git processes, which take more than the default 5 seconds on Windows.
  }, 30_000);

  it("tells a clean rebase from a push that changes the diff", async () => {
    directory = await mkdtemp(join(tmpdir(), "notify-discord-git-"));
    const git = gitIn(directory);
    const commit = async (file: string, content: string): Promise<string> => {
      await writeFile(join(directory, file), content);
      await git(["add", "-A"]);
      const committed = await git(["commit", "-q", "-m", `change ${file}`]);
      if (committed.exitCode !== 0) throw new Error(committed.stderr);
      return (await git(["rev-parse", "HEAD"])).stdout.trim();
    };
    const lines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
    const file = (edit: (all: string[]) => void, top: string[] = []): string => {
      const all = [...top, ...lines];
      edit(all);
      return `${all.join("\n")}\n`;
    };

    await git(["init", "-q", "-b", "main"]);
    const base = await commit(
      "a.txt",
      file(() => {}),
    );
    await git(["switch", "-q", "-c", "feature", base]);
    const before = await commit(
      "a.txt",
      file((all) => all.splice(14, 1, "feature")),
    );
    await git(["switch", "-q", "main"]);
    await commit("b.txt", "other\n");
    // Main adds lines at the top, so the hunk of the feature moves to other line numbers.
    const top = ["new 1", "new 2", "new 3"];
    const m2 = await commit(
      "a.txt",
      file(() => {}, top),
    );
    const onNewMain = async (branch: string, edit: (all: string[]) => void) => {
      await git(["switch", "-q", "-c", branch, m2]);
      return commit("a.txt", file(edit, top));
    };
    const rebased = await onNewMain("rebased", (all) => all.splice(17, 1, "feature"));
    const edited = await onNewMain("edited", (all) => all.splice(17, 1, "feature, fixed"));
    const spaced = await onNewMain("spaced", (all) => all.splice(17, 1, "feature "));

    expect(await sameChange(git, "main", before, rebased)).toBe(true);
    expect(await sameChange(git, "main", before, edited)).toBe(false);
    expect(await sameChange(git, "main", before, spaced)).toBe(false);
    // About 30 git processes, which take more than the default 5 seconds on Windows.
  }, 30_000);

  it("reports a git failure instead of a same change", async () => {
    const failing: Git = async () => ({ exitCode: 128, stdout: "", stderr: "fatal: bad object" });
    await expect(sameChange(failing, "main", "a", "b")).rejects.toThrow(
      "git merge-base failed with 128: fatal: bad object",
    );
  });

  it("reports a git failure instead of a clean merge", async () => {
    const failing: Git = async () => ({ exitCode: 128, stdout: "", stderr: "fatal: bad object" });
    await expect(branchChange(failing, "a", "b", "c")).rejects.toThrow(
      "git merge-tree failed with 128: fatal: bad object",
    );
  });
});

const HOUR = 60 * 60 * 1000;

// An ISO time `hours` before NOW.
function hoursAgo(hours: number): string {
  return new Date(NOW - hours * HOUR).toISOString();
}

describe("waitingSince", () => {
  it("counts from the latest request, or from a later ready for review", () => {
    const timeline: TimelineEvent[] = [
      { event: "review_requested", createdAt: hoursAgo(80), reviewer: "Bob" },
      { event: "review_requested", createdAt: hoursAgo(50), reviewer: "bob" },
      { event: "review_requested", createdAt: hoursAgo(70), reviewer: "carol" },
      { event: "ready_for_review", createdAt: hoursAgo(60) },
      { event: "commented", createdAt: hoursAgo(10) },
    ];
    expect(waitingSince(["bob", "carol", "dave"], timeline)).toEqual([
      { login: "bob", since: hoursAgo(50) },
      { login: "carol", since: hoursAgo(60) },
    ]);
  });

  it("counts from a later reopen, because a closed pull request waits for no one", () => {
    const timeline: TimelineEvent[] = [
      { event: "review_requested", createdAt: hoursAgo(130), reviewer: "bob" },
      { event: "closed", createdAt: hoursAgo(128) },
      { event: "reopened", createdAt: hoursAgo(5) },
    ];
    expect(waitingSince(["bob"], timeline)).toEqual([{ login: "bob", since: hoursAgo(5) }]);
  });
});

describe("planReminder", () => {
  it("mentions every reviewer who waited more than a day, with the days", () => {
    const waiting = [
      { login: "bob", since: hoursAgo(49) },
      { login: "carol", since: hoursAgo(24) },
      { login: "dave", since: hoursAgo(23) },
    ];
    const plan = planReminder(waiting, config, NOW, "all");
    if (plan.kind !== "note") throw new Error(`expected note, got ${plan.kind}`);
    expect(plan.message.content).toBe(
      "Nhắc review: <@222> chưa review sau 2 ngày, @carol chưa review sau 1 ngày.",
    );
    expect(plan.message.allowed_mentions.users).toEqual(["222"]);
  });

  it("skips a pull request whose reviewers are all within a day", () => {
    expect(planReminder([{ login: "bob", since: hoursAgo(5) }], config, NOW, "all")).toEqual({
      kind: "skip",
      reason: "No reviewer is due a reminder.",
    });
  });

  it("reminds in the hourly run only in the first hour of each day of waiting", () => {
    const waiting = [
      { login: "bob", since: hoursAgo(24.5) },
      { login: "carol", since: hoursAgo(30) },
      { login: "dave", since: hoursAgo(48.2) },
    ];
    // The run starts 17 minutes into the hour and counts up to the start of the hour. A run that
    // GitHub starts 50 minutes late still belongs to the same hour.
    for (const late of [0, 50]) {
      const plan = planReminder(waiting, config, NOW + (17 + late) * 60 * 1000, "due");
      if (plan.kind !== "note") throw new Error(`expected note, got ${plan.kind}`);
      expect(plan.message.content).toBe(
        "Nhắc review: <@222> chưa review sau 1 ngày, @dave chưa review sau 2 ngày.",
      );
    }
  });
});

describe("scheduledHour", () => {
  it("gives the hour in which the run was due, for a run up to 59 minutes late", () => {
    const minute = 60 * 1000;
    expect(scheduledHour(NOW + SCHEDULE_MINUTE * minute)).toBe(NOW);
    expect(scheduledHour(NOW + (SCHEDULE_MINUTE + 59) * minute)).toBe(NOW);
    expect(scheduledHour(NOW + (SCHEDULE_MINUTE + 60) * minute)).toBe(NOW + HOUR);
  });

  it("uses the minute of the workflow cron", async () => {
    const workflow = await readFile(
      join(import.meta.dir, "../../.github/workflows/discord-pr-post.yml"),
      "utf8",
    );
    expect(workflow).toContain(`- cron: "${SCHEDULE_MINUTE} * * * *"`);
  });
});

describe("dueThisHour", () => {
  it("matches one hourly slot in each day of waiting after the first 24 hours", () => {
    const due = Array.from({ length: 72 }, (_, hour) => hour).filter((hour) =>
      dueThisHour(hour * HOUR + 30 * 60 * 1000),
    );
    expect(due).toEqual([24, 48]);
    expect(dueThisHour(24 * HOUR)).toBe(true);
    expect(dueThisHour(24 * HOUR - 1)).toBe(false);
  });
});

describe("run", () => {
  const directories: string[] = [];

  afterEach(async () => {
    await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true })));
  });

  type Call = { method: string; url: string; body: unknown; headers: unknown };
  type Artifact = { id: number; name: string; expired: boolean; created_at: string };
  type Fixture = {
    artifacts?: Artifact[][];
    blobs?: Record<number, Uint8Array>;
    comments?: unknown[][];
    // Other GitHub API responses, by full URL.
    responses?: Record<string, unknown>;
    eventName?: string;
    // The status the Discord bot API answers with when the script closes a post.
    archiveStatus?: number;
    // The body of that answer, as Discord sends it.
    archiveError?: string;
    // The bot API's answers to GET requests, by path, as a status and a JSON body.
    botReads?: Record<string, [number, unknown]>;
    // git's answers, by the arguments joined with spaces. Other commands succeed with no output.
    git?: Record<string, Partial<GitResult>>;
  };

  const API = "https://api.github.test/repos/acme/repo";
  const WEBHOOK = "https://discord.test/api/webhooks/1/token";
  const BOT_API = "https://discord.com/api/v10";
  const CHANNELS = `${BOT_API}/channels`;

  function artifact(id: number, createdAt: string, expired = false): Artifact {
    return { id, name: "discord-thread-pr-7", expired, created_at: createdAt };
  }

  async function setup(payload: unknown, fixture: Fixture = {}) {
    const directory = await mkdtemp(join(tmpdir(), "notify-discord-"));
    directories.push(directory);
    const eventPath = join(directory, "event.json");
    await writeFile(eventPath, JSON.stringify(payload));

    const calls: Call[] = [];
    const sleeps: number[] = [];
    const gitCalls: Array<{ args: string[]; env: Record<string, string> | undefined }> = [];
    const artifactListings = [...(fixture.artifacts ?? [])];
    const commentListings = [...(fixture.comments ?? [])];
    const dependencies: Dependencies = {
      fetch: async (url, init = {}) => {
        const method = init.method ?? "GET";
        const body = init.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ method, url, body, headers: init.headers });
        if (url.startsWith("https://discord.test/")) {
          return new Response(JSON.stringify({ id: "1", channel_id: "4242" }), { status: 200 });
        }
        if (url.startsWith(`${BOT_API}/`) && method === "GET") {
          const read = fixture.botReads?.[url.slice(BOT_API.length)];
          if (read === undefined) return new Response("unexpected request", { status: 500 });
          return Response.json(read[1], { status: read[0] });
        }
        if (url.startsWith(`${CHANNELS}/`)) {
          const body = fixture.archiveError ?? "{}";
          return new Response(body, { status: fixture.archiveStatus ?? 200 });
        }
        if (url === `${API}/actions/artifacts?name=discord-thread-pr-7&per_page=100`) {
          return Response.json({ artifacts: artifactListings.shift() ?? [] });
        }
        const download = /\/actions\/artifacts\/(\d+)\/zip$/.exec(url);
        if (download) {
          const location = `https://blob.test/${download[1]}`;
          return new Response(null, { status: 302, headers: { location } });
        }
        const blob = fixture.blobs?.[Number(url.replace("https://blob.test/", ""))];
        if (blob) return new Response(blob, { status: 200 });
        if (url === `${API}/issues/7/comments?per_page=100`) {
          return Response.json(commentListings.shift() ?? []);
        }
        const response = fixture.responses?.[url];
        if (response !== undefined) return Response.json(response);
        return new Response("unexpected request", { status: 500 });
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      now: () => NOW,
      git: async (args, env) => {
        gitCalls.push({ args, env });
        return { exitCode: 0, stdout: "", stderr: "", ...fixture.git?.[args.join(" ")] };
      },
    };
    const env = {
      DISCORD_WEBHOOK_URL: WEBHOOK,
      DISCORD_USER_IDS: '{"alice":"111","bob":"222"}',
      GITHUB_EVENT_NAME: fixture.eventName ?? "pull_request_target",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_OUTPUT: join(directory, "output"),
      GITHUB_REPOSITORY: "acme/repo",
      GITHUB_API_URL: "https://api.github.test",
      GITHUB_TOKEN: "token",
      RUNNER_TEMP: directory,
    };
    return { calls, sleeps, gitCalls, dependencies, env, directory };
  }

  it("skips without calling anything when the webhook secret is missing", async () => {
    const { calls, dependencies, env } = await setup(event());
    const result = await run({ ...env, DISCORD_WEBHOOK_URL: "" }, dependencies);
    expect(result).toContain("skipping");
    expect(calls).toHaveLength(0);
  });

  it("creates the post and hands its thread ID to the upload step", async () => {
    const { calls, dependencies, env, directory } = await setup(event());
    expect(await run(env, dependencies)).toBe("Created post 4242.");

    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${API}/actions/artifacts?name=discord-thread-pr-7&per_page=100`,
      `GET ${API}/issues/7/comments?per_page=100`,
      `POST ${WEBHOOK}?wait=true`,
    ]);
    expect(calls[2]?.body).toMatchObject({
      thread_name: "CDA-1 feat: add login",
      username: "GitHub PR",
    });

    const recordPath = join(directory, "discord-thread", "discord-thread.json");
    expect(await readFile(env.GITHUB_OUTPUT, "utf8")).toBe(
      `artifact-name=discord-thread-pr-7\nrecord-path=${recordPath}\n`,
    );
    expect(JSON.parse(await readFile(recordPath, "utf8"))).toEqual({
      id: "4242",
      mentioned: ["alice", "bob", "carol"],
      createdAt: new Date(NOW).toISOString(),
    });
  });

  it("does not create a post whose thread ID it could not save", async () => {
    const { calls, dependencies, env } = await setup(event());
    await expect(run({ ...env, GITHUB_OUTPUT: "" }, dependencies)).rejects.toThrow(
      "GITHUB_OUTPUT and RUNNER_TEMP",
    );
    expect(calls.some((call) => call.url.startsWith("https://discord.test/"))).toBe(false);
  });

  it("finds the post through the oldest live artifact", async () => {
    const merged = event({ action: "closed" });
    merged.pull_request.merged = true;
    const { calls, dependencies, env } = await setup(merged, {
      artifacts: [
        [
          artifact(6, "2026-11-03T00:00:00Z"),
          artifact(5, "2026-11-01T00:00:00Z", true),
          artifact(7, "2026-11-02T00:00:00Z"),
        ],
      ],
      blobs: { 7: zip(JSON.stringify(record()), 0) },
    });

    expect(await run(env, dependencies)).toBe(
      "Posted to thread 999.\nDISCORD_BOT_TOKEN is not set, so the post stays open.",
    );
    const download = calls.find((call) => call.url === "https://blob.test/7");
    expect(download?.headers).toBeUndefined();
    expect(calls.at(-1)?.url).toBe(`${WEBHOOK}?thread_id=999`);
    expect(calls.at(-1)?.body).toMatchObject({ content: "PR đã được merge vào `main`." });
  });

  it("falls back to the comment marker of a post created before the artifact", async () => {
    const legacy = { user: { login: "github-actions[bot]" }, body: marker(record()) };
    const { calls, dependencies, env } = await setup(event({ action: "closed" }), {
      comments: [[legacy]],
    });
    expect(await run(env, dependencies)).toStartWith("Posted to thread 999.\n");
    expect(calls.at(-1)?.url).toBe(`${WEBHOOK}?thread_id=999`);
  });

  it("closes the post with the bot token after noting a merge", async () => {
    const merged = event({ action: "closed" });
    merged.pull_request.merged = true;
    const { calls, dependencies, env } = await setup(merged, {
      comments: [[{ user: { login: "github-actions[bot]" }, body: marker(record()) }]],
    });

    const result = await run({ ...env, DISCORD_BOT_TOKEN: " bot-token " }, dependencies);
    expect(result).toBe("Posted to thread 999.\nClosed post 999.");
    expect(calls.slice(-2).map((call) => `${call.method} ${call.url}`)).toEqual([
      `POST ${WEBHOOK}?thread_id=999`,
      `PATCH ${CHANNELS}/999`,
    ]);
    expect(calls.at(-1)?.body).toEqual({ archived: true });
    expect(calls.at(-1)?.headers).toMatchObject({ Authorization: "Bot bot-token" });
  });

  it("only warns when Discord refuses to close the post", async () => {
    const { calls, dependencies, env } = await setup(event({ action: "closed" }), {
      comments: [[{ user: { login: "github-actions[bot]" }, body: marker(record()) }]],
      archiveStatus: 403,
    });

    const result = await run({ ...env, DISCORD_BOT_TOKEN: "bot-token" }, dependencies);
    expect(result).toStartWith(
      "Posted to thread 999.\n::warning::Discord did not close post 999: 403.\n",
    );
    expect(result).not.toContain("bot-token");
    expect(calls.some((call) => call.url === `${WEBHOOK}?thread_id=999`)).toBe(true);
  });

  it("names Discord's error code when it refuses to close the post", async () => {
    const { dependencies, env } = await setup(event({ action: "closed" }), {
      comments: [[{ user: { login: "github-actions[bot]" }, body: marker(record()) }]],
      archiveStatus: 403,
      archiveError: JSON.stringify({ message: "Missing\nPermissions", code: 50013 }),
    });

    expect(await run({ ...env, DISCORD_BOT_TOKEN: "bot-token" }, dependencies)).toStartWith(
      "Posted to thread 999.\n::warning::Discord did not close post 999: 403, code 50013 (Missing Permissions).\n",
    );
  });

  it("names the bot, its servers and its access to the post after a refused close", async () => {
    const { calls, dependencies, env } = await setup(event({ action: "closed" }), {
      comments: [[{ user: { login: "github-actions[bot]" }, body: marker(record()) }]],
      archiveStatus: 403,
      archiveError: JSON.stringify({ message: "Missing Access", code: 50001 }),
      botReads: {
        "/users/@me": [200, { id: "555", username: "Other\nbot" }],
        "/users/@me/guilds": [200, [{ id: "1", name: "Team A" }]],
        "/channels/999": [403, { message: "Missing Access", code: 50001 }],
      },
    });

    expect(await run({ ...env, DISCORD_BOT_TOKEN: "bot-token" }, dependencies)).toBe(
      [
        "Posted to thread 999.",
        "::warning::Discord did not close post 999: 403, code 50001 (Missing Access).",
        "The token belongs to bot Other bot (555).",
        "The bot is in: Team A (1).",
        "Discord did not tell whether the bot can read post 999: 403, code 50001 (Missing Access).",
      ].join("\n"),
    );
    const reads = calls.filter((call) => call.method === "GET" && call.url.startsWith(BOT_API));
    const signed = reads.map((call) => JSON.stringify(call.headers).includes("Bot bot-token"));
    expect(signed).toEqual([true, true, true]);
  });

  it("reports a bot that can read the post and is in no server", async () => {
    const { dependencies, env } = await setup(event({ action: "closed" }), {
      comments: [[{ user: { login: "github-actions[bot]" }, body: marker(record()) }]],
      archiveStatus: 403,
      botReads: {
        "/users/@me/guilds": [200, []],
        "/channels/999": [200, { id: "999", parent_id: "77", guild_id: "1" }],
      },
    });

    const lines = (await run({ ...env, DISCORD_BOT_TOKEN: "bot-token" }, dependencies)).split("\n");
    expect(lines.slice(2)).toEqual([
      "Discord did not tell which bot the token belongs to: 500.",
      "The bot is in no server.",
      "The bot can read post 999 in channel 77 of server 1.",
    ]);
  });

  it("does not close the post for a note that is not a merge or a close", async () => {
    const { calls, dependencies, env } = await setup(event({ action: "converted_to_draft" }), {
      comments: [[{ user: { login: "github-actions[bot]" }, body: marker(record()) }]],
    });
    expect(await run({ ...env, DISCORD_BOT_TOKEN: "bot-token" }, dependencies)).toBe(
      "Posted to thread 999.",
    );
    expect(calls.some((call) => call.url.startsWith(CHANNELS))).toBe(false);
  });

  it("ignores comment markers that github-actions did not write", async () => {
    const forged = { user: { login: "mallory" }, body: marker(record()) };
    const { calls, dependencies, env } = await setup(event({ action: "closed" }), {
      comments: [[forged]],
    });
    expect(await run(env, dependencies)).toBe("No post for this pull request.");
    expect(calls).toHaveLength(2);
  });

  it("waits for the post's artifact before mentioning a requested reviewer", async () => {
    const requested = event({ action: "review_requested", requested_reviewer: { login: "dave" } });
    const { calls, sleeps, dependencies, env } = await setup(requested, {
      artifacts: [[], [], [artifact(7, "2026-11-02T00:00:00Z")]],
      blobs: { 7: zip(JSON.stringify(record()), 8, true) },
    });

    expect(await run(env, dependencies)).toBe("Posted to thread 999.");
    expect(sleeps).toEqual([5000, 5000]);
    expect(calls.at(-1)?.url).toBe(`${WEBHOOK}?thread_id=999`);
    expect(calls.at(-1)?.body).toMatchObject({ content: "@dave được request review." });
  });

  it("reports a failed webhook call without the webhook URL", async () => {
    const { dependencies, env } = await setup(event());
    const failing: Dependencies = {
      ...dependencies,
      fetch: async (url, init) =>
        url.startsWith("https://discord.test/")
          ? new Response("rate limited", { status: 429 })
          : dependencies.fetch(url, init),
    };
    await expect(run(env, failing)).rejects.toThrow("Discord webhook failed with 429.");
  });

  it("creates the post untagged when Discord rejects the forum tag", async () => {
    const { calls, dependencies, env } = await setup(event());
    let rejected: unknown;
    const rejecting: Dependencies = {
      ...dependencies,
      fetch: async (url, init) => {
        if (url.startsWith("https://discord.test/") && rejected === undefined) {
          rejected = JSON.parse(String(init?.body));
          return new Response('{"message":"Invalid Form Body"}', { status: 400 });
        }
        return dependencies.fetch(url, init);
      },
    };

    expect(await run({ ...env, DISCORD_FORUM_TAG_ID: "555" }, rejecting)).toBe(
      "::warning::Created post 4242 without the forum tag: Discord rejected DISCORD_FORUM_TAG_ID.",
    );
    expect(rejected).toMatchObject({ applied_tags: ["555"] });
    const retry = calls.find((call) => call.url.startsWith("https://discord.test/"));
    expect(retry?.body).toMatchObject({ thread_name: "CDA-1 feat: add login" });
    expect((retry?.body as { applied_tags?: string[] } | undefined)?.applied_tags).toBeUndefined();
    expect(await readFile(env.GITHUB_OUTPUT, "utf8")).toContain("discord-thread-pr-7");
  });

  it("does not retry a rejected post that has no tag", async () => {
    const { dependencies, env } = await setup(event());
    let posts = 0;
    const rejecting: Dependencies = {
      ...dependencies,
      fetch: async (url, init) => {
        if (!url.startsWith("https://discord.test/")) return dependencies.fetch(url, init);
        posts++;
        return new Response('{"message":"Invalid Form Body"}', { status: 400 });
      },
    };

    await expect(run(env, rejecting)).rejects.toThrow("Discord webhook failed with 400.");
    expect(posts).toBe(1);
  });

  it("notes a push and pings the requested reviewers and the people who reviewed", async () => {
    const pushed = event({ action: "synchronize", after: "abcdef1234567890" });
    const { calls, dependencies, env } = await setup(pushed, {
      artifacts: [[artifact(7, "2026-11-02T00:00:00Z")]],
      blobs: { 7: zip(JSON.stringify(record()), 0) },
      responses: {
        [`${API}/commits/abcdef1234567890`]: { commit: { message: "fix the summary\n\nDetails." } },
        [`${API}/pulls/7/reviews?per_page=100&page=1`]: [
          oldHeadReview(1, "COMMENTED", "dave", 0),
          oldHeadReview(2, "COMMENTED", "Alice", 10),
          oldHeadReview(3, "APPROVED", "bob", 20),
          oldHeadReview(4, "COMMENTED", "copilot[bot]", 30),
        ],
      },
    });

    expect(await run(env, dependencies)).toBe("Posted to thread 999.");
    expect(calls.at(-1)?.url).toBe(`${WEBHOOK}?thread_id=999`);
    expect(calls.at(-1)?.body).toMatchObject({
      content:
        "Chủ PR vừa push code mới: `abcdef1` fix the summary\nReviewer: <@222>, @carol, @dave",
      allowed_mentions: { parse: [], users: ["222"] },
    });
  });

  it("does not read the push when the pull request has no post", async () => {
    const pushed = event({ action: "synchronize", after: "abcdef1234567890" });
    const { calls, dependencies, env } = await setup(pushed);
    expect(await run(env, dependencies)).toBe("No post for this pull request.");
    expect(calls.some((call) => call.url.includes("/commits/"))).toBe(false);
  });

  function relay(review: unknown) {
    const responses: Record<string, unknown> = {
      [`${API}/actions/runs/123/artifacts`]: {
        artifacts: [
          { id: 50, name: "discord-review-event", expired: false, created_at: "2026-11-02" },
        ],
      },
      [`${API}/pulls/7`]: { base: { ref: "main" }, user: { login: "Alice" } },
      [`${API}/pulls/7/reviews?per_page=100&page=1`]: [
        { id: 55, state: "APPROVED", user: { login: "bob" }, submitted_at: "2026-11-02T10:00:00Z" },
      ],
    };
    return {
      eventName: "workflow_run",
      artifacts: [[artifact(7, "2026-11-02T00:00:00Z")]],
      blobs: { 7: zip(JSON.stringify(record()), 0), 50: zip(JSON.stringify(review), 0) },
      responses,
    };
  }

  // GitHub review objects, `minutes` after NOW.
  function reviews(count: number, state: string, login: string, from: number) {
    return Array.from({ length: count }, (_, index) => ({
      id: from + index,
      state,
      user: { login },
      submitted_at: new Date(NOW + (from + index) * 60 * 1000).toISOString(),
    }));
  }

  it("reads every page of reviews and splits thread replies from new comments", async () => {
    const fixture = relay({ pull_request: { number: 7 }, review: { id: 101 } });
    fixture.responses[`${API}/pulls/7/reviews?per_page=100&page=1`] = [
      ...reviews(98, "COMMENTED", "carol", 0),
      ...reviews(2, "COMMENTED", "bob", 98),
    ];
    fixture.responses[`${API}/pulls/7/reviews?per_page=100&page=2`] = [
      ...reviews(2, "COMMENTED", "bob", 100),
    ];
    const comments = (id: number) => `${API}/pulls/7/reviews/${id}/comments?per_page=100`;
    // Reviews 98 and 99 reply in old threads. Review 100 replies and also opens a new thread.
    fixture.responses[comments(98)] = [{ in_reply_to_id: 7001 }];
    fixture.responses[comments(99)] = [{ in_reply_to_id: 7002 }];
    fixture.responses[comments(100)] = [{ in_reply_to_id: 7003 }, { in_reply_to_id: null }];
    fixture.responses[comments(101)] = [{}];
    const { calls, dependencies, env } = await setup({ workflow_run: { id: 123 } }, fixture);

    expect(await run(env, dependencies)).toBe("Posted to thread 999.");
    expect(calls.at(-1)?.body).toMatchObject({
      content: "<@222> đã comment review (2 lần), trả lời 2 thread. <@111>",
    });
    const read = calls.filter((call) => call.url.endsWith("/comments?per_page=100"));
    expect(read.map((call) => call.url)).toEqual([98, 99, 100, 101].map(comments));
  });

  it("does not post a relayed comment that a newer review reports", async () => {
    const fixture = relay({ pull_request: { number: 7 }, review: { id: 1 } });
    fixture.responses[`${API}/pulls/7/reviews?per_page=100&page=1`] = reviews(
      2,
      "COMMENTED",
      "bob",
      1,
    );
    const { calls, dependencies, env } = await setup({ workflow_run: { id: 123 } }, fixture);

    expect(await run(env, dependencies)).toBe(
      "A newer review from the same reviewer reports this one.",
    );
    expect(calls.some((call) => call.url.startsWith("https://discord.test/"))).toBe(false);
  });

  it("posts a relayed review after reading it back from GitHub", async () => {
    const fixture = relay({ pull_request: { number: 7 }, review: { id: 55 } });
    const { calls, dependencies, env } = await setup({ workflow_run: { id: 123 } }, fixture);

    expect(await run(env, dependencies)).toBe("Posted to thread 999.");
    expect(calls.at(-1)?.url).toBe(`${WEBHOOK}?thread_id=999`);
    expect(calls.at(-1)?.body).toMatchObject({
      content: "<@222> đã approve. <@111>",
      allowed_mentions: { parse: [], users: ["111"] },
    });
  });

  it("ignores a relayed review on a pull request that does not target main", async () => {
    const fixture = relay({ pull_request: { number: 7 }, review: { id: 55 } });
    fixture.responses[`${API}/pulls/7`] = { base: { ref: "develop" }, user: { login: "Alice" } };
    const { dependencies, env } = await setup({ workflow_run: { id: 123 } }, fixture);
    expect(await run(env, dependencies)).toBe("The pull request does not target main.");
  });

  it("rejects a relayed review without a numeric pull request and review ID", async () => {
    const fixture = relay({ pull_request: { number: "7" }, review: { id: 55 } });
    const { dependencies, env } = await setup({ workflow_run: { id: 123 } }, fixture);
    await expect(run(env, dependencies)).rejects.toThrow("no pull request number or review ID");
  });
  it("warns the author on Discord when a push to main makes a pull request conflict", async () => {
    const AFTER = "abcdef1234567890";
    const BEFORE = "1234567890abcdef";
    const conflictCheck = `merge-tree --write-tree --no-messages ${AFTER} refs/discord/pr-7`;
    const { calls, gitCalls, dependencies, env } = await setup(
      { before: BEFORE, after: AFTER },
      {
        eventName: "push",
        artifacts: [[artifact(7, "2026-11-02T00:00:00Z")]],
        blobs: { 7: zip(JSON.stringify(record()), 0) },
        responses: {
          [`${API}/pulls?state=open&base=main&per_page=100&page=1`]: [
            { number: 7, draft: false, user: { login: "Alice" } },
            { number: 8, draft: true, user: { login: "bob" } },
            { number: 9, draft: false, user: { login: "bob" } },
          ],
          [`${API}/commits/${AFTER}/pulls`]: [
            {
              number: 98,
              merged_at: "2026-11-02T09:59:00Z",
              user: { login: "bob" },
              base: { ref: "main" },
            },
          ],
          [`${API}/actions/artifacts?name=discord-thread-pr-9&per_page=100`]: { artifacts: [] },
          [`${API}/issues/9/comments?per_page=100`]: [],
        },
        git: { [conflictCheck]: { exitCode: 1, stdout: "tree\n" } },
      },
    );

    expect(await run(env, dependencies)).toBe(
      [
        "PR #7: Posted to thread 999.",
        "PR #8: Draft pull request.",
        "PR #9: No post for this pull request.",
      ].join("\n"),
    );
    const posts = calls.filter((call) => call.url.startsWith("https://discord.test/"));
    expect(posts.map((call) => call.url)).toEqual([`${WEBHOOK}?thread_id=999`]);
    expect(posts[0]?.body).toMatchObject({ allowed_mentions: { parse: [], users: ["111"] } });
    const content = (posts[0]?.body as { content?: string } | undefined)?.content;
    expect(content).toStartWith(
      "<@111> PR đang conflict với `main` sau khi #98 của <@222> được merge.\nKhi còn conflict,",
    );

    expect(gitCalls.map((call) => call.args.join(" "))).toEqual([
      "fetch --no-tags --quiet origin +refs/pull/7/head:refs/discord/pr-7",
      conflictCheck,
      `merge-tree --write-tree --no-messages ${BEFORE} refs/discord/pr-7`,
    ]);
    // The token reaches git through the environment, never through the arguments.
    expect(gitCalls[0]?.env).toEqual({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${btoa("x-access-token:token")}`,
    });
    expect(gitCalls.some((call) => call.args.join(" ").includes("token"))).toBe(false);
  });

  it("warns about a pull request it cannot check and goes on with the others", async () => {
    const { dependencies, env } = await setup(
      { before: "1234567890abcdef", after: "abcdef1234567890" },
      {
        eventName: "push",
        artifacts: [[artifact(7, "2026-11-02T00:00:00Z")]],
        blobs: { 7: zip(JSON.stringify(record()), 0) },
        responses: {
          [`${API}/pulls?state=open&base=main&per_page=100&page=1`]: [
            { number: 7, draft: false, user: { login: "Alice" } },
            { number: 8, draft: true, user: { login: "bob" } },
          ],
          [`${API}/commits/abcdef1234567890/pulls`]: [],
        },
        git: {
          "fetch --no-tags --quiet origin +refs/pull/7/head:refs/discord/pr-7": {
            exitCode: 128,
            stderr: "fatal: couldn't find remote ref",
          },
        },
      },
    );
    expect(await run(env, dependencies)).toBe(
      "::warning::PR #7: git fetch failed with 128: fatal: couldn't find remote ref\nPR #8: Draft pull request.",
    );
  });

  it("does nothing for a push to main without an earlier commit", async () => {
    const { calls, dependencies, env } = await setup(
      { before: "0".repeat(40), after: "abcdef1234567890" },
      { eventName: "push" },
    );
    expect(await run(env, dependencies)).toBe("The push has no earlier main to compare with.");
    expect(calls).toHaveLength(0);
  });

  const NEW_HEAD = "abcdef1234567890";
  const FETCH_HEADS = `fetch --no-tags --quiet origin ${OLD_HEAD} ${NEW_HEAD}`;

  // git's answers for a push from OLD_HEAD to NEW_HEAD, whose diffs from main are `before` and
  // `after`. The hunk headers and index lines differ, as they do after a rebase.
  function pushDiffs(before: string, after: string): Record<string, Partial<GitResult>> {
    const diff = (index: string, hunk: string, body: string) =>
      `diff --git a/a.txt b/a.txt\nindex ${index}\n--- a/a.txt\n+++ b/a.txt\n${hunk}\n${body}`;
    return {
      [`merge-base HEAD ${OLD_HEAD}`]: { stdout: "1111111\n" },
      [`merge-base HEAD ${NEW_HEAD}`]: { stdout: "2222222\n" },
      [`diff --no-color --no-ext-diff 1111111 ${OLD_HEAD}`]: {
        stdout: diff("aaa..bbb 100644", "@@ -12,7 +12,7 @@", before),
      },
      [`diff --no-color --no-ext-diff 2222222 ${NEW_HEAD}`]: {
        stdout: diff("ccc..ddd 100644", "@@ -15,7 +15,7 @@ top", after),
      },
    };
  }

  function latePush(
    history: unknown[],
    relayRuns: string[],
    git = pushDiffs("-old\n+new\n", "-old\n+newer\n"),
  ) {
    const runs = `${API}/actions/workflows/discord-pr-review-relay.yml/runs?event=pull_request_review&head_sha=${OLD_HEAD}&per_page=100&page=1`;
    return {
      artifacts: [[artifact(7, "2026-11-02T00:00:00Z")]],
      blobs: { 7: zip(JSON.stringify(record()), 0) },
      responses: {
        [`${API}/commits/${NEW_HEAD}`]: { commit: { message: "fix the conflict" } },
        [`${API}/pulls/7/reviews?per_page=100&page=1`]: history,
        [runs]: { workflow_runs: relayRuns.map((created_at) => ({ created_at })) },
      },
      git,
    };
  }

  it("does not ping the reviewers for a push that left the change as it was", async () => {
    const pushed = event({ action: "synchronize", before: OLD_HEAD, after: NEW_HEAD });
    const fixture = latePush([], [], pushDiffs("-old\n+new\n", "-old\n+new\n"));
    const { calls, gitCalls, dependencies, env } = await setup(pushed, fixture);

    expect(await run(env, dependencies)).toBe(
      "The push left the change of the pull request as it was.",
    );
    expect(calls.some((call) => call.url.startsWith("https://discord.test/"))).toBe(false);
    expect(gitCalls[0]?.args.join(" ")).toBe(FETCH_HEADS);
    // The token reaches git through the environment, never through the arguments.
    expect(gitCalls[0]?.env).toMatchObject({ GIT_CONFIG_COUNT: "1" });
    expect(gitCalls.some((call) => call.args.join(" ").includes("token"))).toBe(false);
    // The skipped note needs no commit title.
    expect(calls.some((call) => call.url.includes("/commits/"))).toBe(false);
  });

  it("still reports a missed review when the push left the change as it was", async () => {
    const pushed = event({ action: "synchronize", before: OLD_HEAD, after: NEW_HEAD });
    const fixture = latePush(
      [oldHeadReview(1, "CHANGES_REQUESTED", "bob", 60)],
      [],
      pushDiffs("-old\n+new\n", "-old\n+new\n"),
    );
    const { calls, dependencies, env } = await setup(pushed, fixture);

    expect(await run(env, dependencies)).toBe(
      [
        "Posted a late review note to thread 999.",
        "The push left the change of the pull request as it was.",
      ].join("\n"),
    );
    const posts = calls.filter((call) => call.url.startsWith("https://discord.test/"));
    expect(posts.map((call) => (call.body as { content: string }).content)).toEqual([
      `<@222> yêu cầu sửa ${LATE}. <@111>`,
    ]);
  });

  it("still pings the reviewers when git cannot compare the push", async () => {
    const pushed = event({ action: "synchronize", before: OLD_HEAD, after: NEW_HEAD });
    const fixture = latePush([], [], {
      [FETCH_HEADS]: { exitCode: 128, stderr: "fatal: remote error: upload-pack: not our ref" },
    });
    const { calls, dependencies, env } = await setup(pushed, fixture);

    expect(await run(env, dependencies)).toBe(
      [
        "::warning::Could not compare the push with the previous head: git fetch failed with 128: fatal: remote error: upload-pack: not our ref",
        "Posted to thread 999.",
      ].join("\n"),
    );
    const posts = calls.filter((call) => call.url.startsWith("https://discord.test/"));
    expect(posts).toHaveLength(1);
  });

  // A GitHub review object of OLD_HEAD, `seconds` after NOW.
  function oldHeadReview(id: number, state: string, login: string, seconds: number, body = "") {
    return { id, state, user: { login }, submitted_at: at(seconds), commit_id: OLD_HEAD, body };
  }

  it("reports the reviews the relay missed before the push note", async () => {
    const pushed = event({ action: "synchronize", before: OLD_HEAD, after: "abcdef1234567890" });
    const fixture = latePush(
      [
        oldHeadReview(1, "CHANGES_REQUESTED", "bob", 60),
        oldHeadReview(2, "COMMENTED", "carol", 120, "Có chỗ cần xem."),
        oldHeadReview(3, "APPROVED", "dave", 180),
      ],
      [at(183)],
    );
    const { calls, dependencies, env } = await setup(pushed, fixture);

    expect(await run(env, dependencies)).toBe(
      [
        "Posted a late review note to thread 999.",
        "Posted a late review note to thread 999.",
        "Posted to thread 999.",
      ].join("\n"),
    );
    const posts = calls.filter((call) => call.url.startsWith("https://discord.test/"));
    expect(posts.map((call) => (call.body as { content: string }).content)).toEqual([
      `<@222> yêu cầu sửa ${LATE}. <@111>`,
      `@carol đã comment review ${LATE}. <@111>`,
      "Chủ PR vừa push code mới: `abcdef1` fix the conflict\nReviewer: <@222>, @carol, @dave",
    ]);
  });

  it("still notes the push when the missed reviews cannot be read", async () => {
    const pushed = event({ action: "synchronize", before: OLD_HEAD, after: "abcdef1234567890" });
    const fixture = latePush([oldHeadReview(1, "CHANGES_REQUESTED", "bob", 60)], []);
    const { responses } = fixture as { responses: Record<string, unknown> };
    for (const url of Object.keys(responses)) {
      if (url.includes("/actions/workflows/")) delete responses[url];
    }
    const { calls, dependencies, env } = await setup(pushed, fixture);

    const [warning, posted] = (await run(env, dependencies)).split("\n");
    expect(warning).toStartWith("::warning::Could not look for missed reviews: GitHub /actions/");
    expect(posted).toBe("Posted to thread 999.");
    const posts = calls.filter((call) => call.url.startsWith("https://discord.test/"));
    expect(posts).toHaveLength(1);
  });

  it("reads every page of the open pull requests on a push to main", async () => {
    const drafts = Array.from({ length: 100 }, (_, index) => ({
      number: 100 + index,
      draft: true,
      user: { login: "bob" },
    }));
    const { dependencies, env } = await setup(
      { before: "1234567890abcdef", after: "abcdef1234567890" },
      {
        eventName: "push",
        responses: {
          [`${API}/pulls?state=open&base=main&per_page=100&page=1`]: drafts,
          [`${API}/pulls?state=open&base=main&per_page=100&page=2`]: [
            { number: 9, draft: false, user: { login: "bob" } },
          ],
          [`${API}/commits/abcdef1234567890/pulls`]: [],
          [`${API}/actions/artifacts?name=discord-thread-pr-9&per_page=100`]: { artifacts: [] },
          [`${API}/issues/9/comments?per_page=100`]: [],
        },
      },
    );
    expect((await run(env, dependencies)).split("\n").at(-1)).toBe(
      "PR #9: No post for this pull request.",
    );
  });

  it("does not read the relay runs when nobody reviewed the old head", async () => {
    const pushed = event({ action: "synchronize", before: OLD_HEAD, after: "abcdef1234567890" });
    const fixture = latePush([oldHeadReview(1, "COMMENTED", "Alice", 60)], []);
    const { calls, dependencies, env } = await setup(pushed, fixture);

    expect(await run(env, dependencies)).toBe("Posted to thread 999.");
    expect(calls.some((call) => call.url.includes("/actions/workflows/"))).toBe(false);
  });

  it("reminds in the hourly run the reviewers whose 24 hours just ended", async () => {
    const { calls, dependencies, env } = await setup(
      { schedule: "17 * * * *" },
      {
        eventName: "schedule",
        artifacts: [[artifact(7, "2026-11-02T00:00:00Z")]],
        blobs: { 7: zip(JSON.stringify(record()), 0) },
        responses: {
          [`${API}/pulls?state=open&base=main&per_page=100&page=1`]: [
            {
              number: 7,
              draft: false,
              user: { login: "Alice" },
              requested_reviewers: [{ login: "bob" }, { login: "carol" }],
            },
            { number: 8, draft: true, user: { login: "bob" }, requested_reviewers: [] },
            {
              number: 9,
              draft: false,
              user: { login: "bob" },
              requested_reviewers: [{ login: "Bob" }, { login: "copilot[bot]" }],
            },
            {
              number: 10,
              draft: false,
              user: { login: "bob" },
              requested_reviewers: [{ login: "carol" }],
            },
          ],
          [`${API}/issues/10/timeline?per_page=100&page=1`]: [
            {
              event: "review_requested",
              created_at: hoursAgo(30),
              requested_reviewer: { login: "carol" },
            },
          ],
          [`${API}/issues/7/timeline?per_page=100&page=1`]: [
            {
              event: "review_requested",
              created_at: hoursAgo(24.5),
              requested_reviewer: { login: "bob" },
            },
            {
              event: "review_requested",
              created_at: hoursAgo(3),
              requested_reviewer: { login: "carol" },
            },
          ],
        },
      },
    );

    // The hourly run starts at minute 17 of the hour of NOW.
    const scheduled = { ...dependencies, now: () => NOW + SCHEDULE_MINUTE * 60 * 1000 };
    expect(await run(env, scheduled)).toBe(
      [
        "PR #7: Posted to thread 999.",
        "PR #8: Draft pull request.",
        "PR #9: No pending reviewer.",
        "PR #10: No reviewer is due a reminder.",
      ].join("\n"),
    );
    const posts = calls.filter((call) => call.url.startsWith("https://discord.test/"));
    expect(posts.map((call) => call.url)).toEqual([`${WEBHOOK}?thread_id=999`]);
    expect(posts[0]?.body).toMatchObject({
      content: "Nhắc review: <@222> chưa review sau 1 ngày.",
      allowed_mentions: { parse: [], users: ["222"] },
    });
    // The author and bots owe no review, so PR #9 costs no timeline read. PR #10 has nothing due
    // in this hour, so its post is not looked up.
    expect(calls.some((call) => call.url.includes("/issues/9/"))).toBe(false);
    expect(calls.some((call) => call.url.includes("discord-thread-pr-10"))).toBe(false);
  });

  it("reminds every late reviewer when the workflow is run by hand", async () => {
    const { calls, dependencies, env } = await setup(
      {},
      {
        eventName: "workflow_dispatch",
        artifacts: [[artifact(7, "2026-11-02T00:00:00Z")]],
        blobs: { 7: zip(JSON.stringify(record()), 0) },
        responses: {
          [`${API}/pulls?state=open&base=main&per_page=100&page=1`]: [
            {
              number: 10,
              draft: false,
              user: { login: "Alice" },
              requested_reviewers: [{ login: "carol" }],
            },
            {
              number: 7,
              draft: false,
              user: { login: "Alice" },
              requested_reviewers: [{ login: "bob" }],
            },
          ],
          // Outside its hourly slot, which a run by hand does not wait for.
          [`${API}/issues/7/timeline?per_page=100&page=1`]: [
            {
              event: "review_requested",
              created_at: hoursAgo(30),
              requested_reviewer: { login: "bob" },
            },
          ],
        },
      },
    );

    // The timeline of PR #10 cannot be read, which must not stop the reminder of PR #7.
    expect(await run(env, dependencies)).toBe(
      [
        "::warning::PR #10: GitHub /issues/10/timeline?per_page=100&page=1 failed with 500.",
        "PR #7: Posted to thread 999.",
      ].join("\n"),
    );
    const posts = calls.filter((call) => call.url.startsWith("https://discord.test/"));
    expect(posts[0]?.body).toMatchObject({
      content: "Nhắc review: <@222> chưa review sau 1 ngày.",
    });
  });
});
