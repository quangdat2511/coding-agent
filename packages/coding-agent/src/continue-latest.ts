import { homedir } from "node:os";
import { messageOf, type Redact } from "./diagnostics.ts";
import type { ResumeRefusal } from "./session-controller.ts";
import { listSessions, type SessionListEntry } from "./session-list.ts";
import { type SessionLocks, shownPath, shownPid } from "./session-lock.ts";
import { quotedSessionName } from "./session-name.ts";

const SHORT_ID_LENGTH = 8;

function listedRefusal({ status }: SessionListEntry): ResumeRefusal | undefined {
  switch (status.kind) {
    case "damaged":
    case "newer":
      return { code: status.kind };
    case "openElsewhere": {
      const { kind: _kind, ...holder } = status;
      return { code: "held", ...holder };
    }
    case "current":
    case "interrupted":
    case "free":
      return undefined;
    default: {
      const unhandled: never = status;
      throw new Error(`Unhandled Session status: ${JSON.stringify(unhandled)}`);
    }
  }
}

export function latestRefusedMessage(
  { id, name }: SessionListEntry,
  reason: ResumeRefusal,
  lockPath: string,
): string {
  const latest = `The latest Session, ${name ? quotedSessionName(name) : id.slice(0, SHORT_ID_LENGTH)},`;
  switch (reason.code) {
    case "held": {
      const known = reason.pid !== undefined;
      return (
        `${latest} is open in another terminal${known ? ` (${shownPid(reason)})` : ""}. ` +
        "Quit it there, or use --resume to pick another Session. " +
        `If no Coding Agent is running${known ? ` as ${shownPid(reason)}` : " there"}, delete ${lockPath}.`
      );
    }
    case "damaged":
      return `${latest} is damaged. Use --resume to pick another.`;
    case "newer":
      return `${latest} was saved by a newer Coding Agent. Use --resume to pick another.`;
    case "not_found":
      return `${latest} cannot be opened: its Session file is gone`;
    case "failed":
      return `${latest} cannot be opened: ${reason.message}`;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

export async function pickLatest(
  locks: SessionLocks,
  redact: Redact,
): Promise<
  | { readonly ok: true; readonly latest: SessionListEntry }
  | { readonly ok: false; readonly message: string }
> {
  const shownRoot = shownPath(locks.repoRoot, homedir());
  let listed: SessionListEntry | undefined;
  try {
    [listed] = await listSessions(locks);
  } catch (error) {
    const message = `The Sessions of ${shownRoot} cannot be read: ${messageOf(error)}`;
    return { ok: false, message };
  }
  if (listed === undefined) {
    return { ok: false, message: `No Session to continue in ${shownRoot}` };
  }
  // Redacted before a message cuts it: a cut credential would no longer match.
  const latest = { ...listed, name: redact(listed.name ?? "") };
  const refusal = listedRefusal(latest);
  if (refusal === undefined) return { ok: true, latest };
  return { ok: false, message: latestRefusedMessage(latest, refusal, locks.pathOf(latest.id)) };
}
