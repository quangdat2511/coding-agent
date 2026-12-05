import { homedir } from "node:os";
import { messageOf, type Redact } from "./diagnostics.ts";
import { type PickedSession, resumeRefusedMessage } from "./resume-session.ts";
import type { ResumeRefusal } from "./session-controller.ts";
import { listSessions, type SessionListEntry } from "./session-list.ts";
import { type SessionLocks, shownPath } from "./session-lock.ts";
import { shownSessionName } from "./session-name.ts";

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

export async function pickLatest(
  locks: SessionLocks,
  redact: Redact,
): Promise<
  | { readonly ok: true; readonly picked: PickedSession }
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
  const lockPath = locks.pathOf(latest.id);
  const refusalMessage = (reason: ResumeRefusal) =>
    resumeRefusedMessage(`The latest Session, ${shownSessionName(latest)},`, reason, lockPath);
  const refusal = listedRefusal(latest);
  if (refusal !== undefined) return { ok: false, message: refusalMessage(refusal) };
  return { ok: true, picked: { id: latest.id, locks, refusalMessage } };
}
