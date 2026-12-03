import type { RunEvent, RunEventType } from "@coding-agent/agent-core";
import { type Redact, redactValue } from "./diagnostics.ts";

const OMITTED_EVENTS: ReadonlySet<RunEventType> = new Set<RunEventType>([
  "assistant_content_delta",
  "tool_execution_progress",
  "verification_progress",
]);

export const isStored = ({ type }: RunEvent): boolean => !OMITTED_EVENTS.has(type);

export const versionedSerializer =
  (schemaVersion: number, redact: Redact) =>
  (content: object, indent?: number): string =>
    `${JSON.stringify(redactValue({ schemaVersion, ...content }, redact), null, indent)}\n`;
