export type CredentialSource =
  | "login"
  | "key_command"
  | "models_file_env"
  | "extension_env"
  | "environment";

type CredentialStatusNote = "key_command_not_run" | "login_expired_refreshable" | "login_ignored";

export type CredentialFailure =
  | { readonly kind: "key_command_failed" }
  | { readonly kind: "login_expired" }
  | { readonly kind: "login_replaced" }
  | { readonly kind: "login_invalid" }
  | { readonly kind: "request_rejected"; readonly httpStatus: 401 | 403 };

export type CredentialStatus = (
  | { readonly state: "ready"; readonly source: CredentialSource }
  | {
      readonly state: "failing";
      readonly source: CredentialSource;
      readonly failure: CredentialFailure;
    }
  | { readonly state: "keyless" | "missing"; readonly source: "none" }
) & { readonly note?: CredentialStatusNote };

export function snapshotStatus(status: CredentialStatus): CredentialStatus {
  const { state, source, note } = status;
  const notes = note === undefined ? {} : { note };
  if (state === "ready") return Object.freeze({ state, source, ...notes });
  if (source === "none") return Object.freeze({ state, source, ...notes });
  const { kind } = status.failure;
  const failure =
    kind === "request_rejected" ? { kind, httpStatus: status.failure.httpStatus } : { kind };
  return Object.freeze({ state, source, ...notes, failure: Object.freeze(failure) });
}

interface CredentialLabelInputs {
  readonly providerId: string;
  readonly variable?: string;
  readonly requiredEnvVars?: readonly string[];
  readonly modelsFileEnv?: boolean;
  readonly extensionId?: string;
  readonly subscriptionLogin?: boolean;
}

export function formatCredentialLabel(
  status: CredentialStatus,
  {
    providerId,
    variable,
    requiredEnvVars,
    modelsFileEnv,
    extensionId,
    subscriptionLogin,
  }: CredentialLabelInputs,
): string {
  const extensionVar = variable ?? requiredEnvVars?.[0];
  const extensionLabel =
    extensionId === undefined || extensionVar === undefined
      ? undefined
      : `${extensionVar} (extension: ${extensionId})`;
  if (status.state === "failing") {
    switch (status.failure.kind) {
      case "key_command_failed":
        return "⚠ key command failed";
      case "login_expired":
        return `⚠ sign-in expired: run /login ${providerId}`;
      case "login_replaced":
        return "⚠ sign-in replaced: restart Coding Agent";
      case "login_invalid":
        return `⚠ invalid login entry: fix or run /logout ${providerId}`;
      case "request_rejected":
        return `⚠ last request rejected (${status.failure.httpStatus})${extensionLabel === undefined ? "" : ` — ${extensionLabel}`}`;
    }
  }

  switch (status.source) {
    case "login":
      return subscriptionLogin ? "signed in (subscription)" : "signed in";
    case "key_command":
      return status.note === "key_command_not_run" ? "key command (not run yet)" : "key command";
    case "models_file_env":
      return variable === undefined ? "models.json" : `${variable} (models.json)`;
    case "extension_env":
      return extensionLabel ?? variable ?? "environment";
    case "environment":
      return variable ?? "environment";
    case "none":
      if (status.state === "keyless") return "no key needed";
      if (extensionLabel !== undefined) return `no credential: ${extensionLabel} is not set`;
      if (!requiredEnvVars?.length) return "no credential";
      return modelsFileEnv
        ? `no credential: ${requiredEnvVars[0]} is not set`
        : `no credential: set ${requiredEnvVars.join(" or ")}`;
  }
}
