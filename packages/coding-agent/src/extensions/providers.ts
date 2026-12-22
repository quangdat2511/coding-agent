import type { Provider } from "@coding-agent/ai";
import type { ExtensionAPI, ExtensionProviderProblem, ExtensionProviderUpdate } from "./public.ts";

export interface ValidatedExtensionProvider {
  readonly provider: Provider;
  readonly apiKeyEnv?: string;
}

export interface ExtensionProviderDirectory {
  validate(declaration: unknown): ExtensionProviderValidation;
  ownerOf(id: string): string | undefined;
  publish(
    owner: string,
    changes: ReadonlyMap<string, ValidatedExtensionProvider | undefined>,
  ): void;
  removeOwnedBy(owners: ReadonlySet<string>): void;
}

const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
const MAX_PROVIDER_ID_LENGTH = 64;

function isValidProviderId(id: string): boolean {
  return id.length <= MAX_PROVIDER_ID_LENGTH && PROVIDER_ID_RE.test(id);
}

export type ExtensionProviderValidation =
  | { readonly value: ValidatedExtensionProvider }
  | { readonly problem: ExtensionProviderProblem };

type ProviderMethods = Pick<ExtensionAPI, "registerProvider" | "unregisterProvider">;

export interface ExtensionProviderTransaction {
  readonly api: ProviderMethods;
  assertCommittable(): void;
  commit(): void;
  invalidate(): void;
}

export function beginExtensionProviderTransaction(
  id: string,
  directory: ExtensionProviderDirectory | undefined,
  onConflict: (message: string) => void,
): ExtensionProviderTransaction {
  let phase: "setup" | "committed" | "stale" = "setup";
  let rejection: string | undefined;
  const registeredDuringSetup = new Set<string>();
  const staged = new Map<string, ValidatedExtensionProvider>();
  const stagedConflicts: string[] = [];

  const assertActive = () => {
    if (phase === "stale") throw new Error(`Extension "${id}" API handle is stale`);
  };
  const reject = (problem: ExtensionProviderProblem): ExtensionProviderUpdate => {
    if (phase === "setup") {
      rejection ??= `${problem.code}${problem.path ? ` at ${problem.path}` : ""}: ${problem.message}`;
    }
    return { status: "rejected", problems: [problem] };
  };
  const emitConflict = (providerId: string): void => {
    try {
      onConflict(
        `Extension "${id}" skipped provider "${providerId}": already registered by another Extension.`,
      );
    } catch {
      // A diagnostic listener cannot veto another Extension's registration.
    }
  };
  const conflict = (providerId: string): ExtensionProviderUpdate => {
    if (phase === "setup") {
      stagedConflicts.push(providerId);
    } else {
      emitConflict(providerId);
    }
    return { status: "skipped", reason: "provider_conflict" };
  };

  return {
    api: {
      registerProvider(declaration) {
        assertActive();
        if (directory === undefined)
          return reject({
            code: "invalid_declaration",
            message: "Provider registration is unavailable here.",
          });
        const validated = directory.validate(declaration);
        if ("problem" in validated) return reject(validated.problem);
        const providerId = validated.value.provider.id;
        if (phase === "setup") {
          if (registeredDuringSetup.has(providerId)) {
            return reject({
              code: "duplicate_registration",
              path: "id",
              message: "Provider id was registered twice during setup.",
            });
          }
          registeredDuringSetup.add(providerId);
        }
        const owner = directory.ownerOf(providerId);
        if (owner !== undefined && owner !== id) return conflict(providerId);
        if (phase === "setup") {
          staged.set(providerId, validated.value);
          return { status: "staged" };
        }
        directory.publish(id, new Map([[providerId, validated.value]]));
        return { status: "applied", change: owner === undefined ? "registered" : "replaced" };
      },
      unregisterProvider(providerId) {
        assertActive();
        if (typeof providerId !== "string" || !isValidProviderId(providerId))
          return reject({
            code: "invalid_declaration",
            path: "id",
            message: "Provider id is invalid.",
          });
        if (staged.delete(providerId)) return { status: "staged" };
        const owner = directory?.ownerOf(providerId);
        if (directory === undefined || owner === undefined)
          return { status: "skipped", reason: "not_registered" };
        if (owner !== id)
          return reject({
            code: "not_owner",
            path: "id",
            message: "Only the owning Extension can unregister this provider.",
          });
        directory.publish(id, new Map([[providerId, undefined]]));
        return { status: "applied", change: "removed" };
      },
    },
    assertCommittable() {
      if (rejection !== undefined) throw new Error(rejection);
    },
    commit() {
      phase = "committed";
      const conflicts = [...stagedConflicts];
      stagedConflicts.length = 0;
      for (const providerId of staged.keys()) {
        const owner = directory?.ownerOf(providerId);
        if (owner !== undefined && owner !== id) {
          staged.delete(providerId);
          conflicts.push(providerId);
        }
      }
      const changes = new Map(staged);
      staged.clear();
      registeredDuringSetup.clear();
      if (changes.size > 0) directory?.publish(id, changes);
      for (const providerId of conflicts) emitConflict(providerId);
    },
    invalidate() {
      phase = "stale";
      staged.clear();
      stagedConflicts.length = 0;
      registeredDuringSetup.clear();
    },
  };
}
