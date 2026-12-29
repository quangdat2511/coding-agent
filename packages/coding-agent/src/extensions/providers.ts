import type { Provider } from "@coding-agent/ai";
import type {
  ExtensionAPI,
  ExtensionProviderProblem,
  ExtensionVirtualModelDeclaration,
  ExtensionVirtualModelsProblem,
} from "./public.ts";

export interface ValidatedExtensionProvider {
  readonly kind: "physical";
  readonly provider: Provider;
  readonly apiKeyEnv?: string;
}

export interface ValidatedExtensionVirtualModel {
  readonly id: string;
  readonly name: string;
  readonly route: ExtensionVirtualModelDeclaration["route"];
}

export interface ValidatedExtensionVirtualModels {
  readonly kind: "virtual";
  readonly provider: string;
  readonly models: readonly ValidatedExtensionVirtualModel[];
}

// What one provider id holds: a Model Provider or a group of Virtual Models, never both
// (ADR 0011 §7.2).
export type ExtensionModelRegistration =
  | ValidatedExtensionProvider
  | ValidatedExtensionVirtualModels;

export interface ExtensionProviderDirectory {
  validate(declaration: unknown): ExtensionProviderValidation;
  validateVirtualModels(declaration: unknown): ExtensionVirtualModelsValidation;
  registrationOf(
    id: string,
  ): { readonly owner: string; readonly kind: ExtensionModelRegistration["kind"] } | undefined;
  publish(
    owner: string,
    changes: ReadonlyMap<string, ExtensionModelRegistration | undefined>,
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

export type ExtensionVirtualModelsValidation =
  | { readonly value: ValidatedExtensionVirtualModels }
  | { readonly problem: ExtensionVirtualModelsProblem };

type ProviderMethods = Pick<
  ExtensionAPI,
  "registerProvider" | "unregisterProvider" | "registerVirtualModels" | "unregisterVirtualModels"
>;

export interface ExtensionProviderTransaction {
  readonly api: ProviderMethods;
  assertCommittable(): void;
  commit(): void;
  invalidate(): void;
}

type Kind = ExtensionModelRegistration["kind"];

// How each registration surface names its subject and the field of the provider id.
const SURFACES = {
  physical: { subject: "Provider", idPath: "id", other: "Virtual Models" },
  virtual: { subject: "Virtual Models", idPath: "provider", other: "a Model Provider" },
} as const satisfies Record<Kind, object>;

export interface ExtensionProviderConflictDetail {
  readonly providerId: string;
  readonly winnerExtensionId: string;
  readonly loserExtensionId: string;
  readonly message: string;
}

export function beginExtensionProviderTransaction(
  id: string,
  directory: ExtensionProviderDirectory | undefined,
  onConflict: (message: string) => void,
  onConflictDetail?: (conflict: ExtensionProviderConflictDetail) => void,
): ExtensionProviderTransaction {
  let phase: "setup" | "committed" | "stale" = "setup";
  let rejection: string | undefined;
  const registeredDuringSetup = new Map<string, Kind>();
  const staged = new Map<string, ExtensionModelRegistration>();
  const stagedConflicts: Array<{
    readonly providerId: string;
    readonly winnerExtensionId: string;
  }> = [];

  const assertActive = () => {
    if (phase === "stale") throw new Error(`Extension "${id}" API handle is stale`);
  };
  const reject = <Problem extends ExtensionProviderProblem>(problem: Problem) => {
    if (phase === "setup") {
      rejection ??= `${problem.code}${problem.path ? ` at ${problem.path}` : ""}: ${problem.message}`;
    }
    return { status: "rejected", problems: [problem] } as const;
  };
  const emitConflict = (providerId: string, winnerExtensionId: string): void => {
    const message = `Extension "${id}" skipped provider "${providerId}": already registered by another Extension.`;
    try {
      onConflictDetail?.({
        providerId,
        winnerExtensionId,
        loserExtensionId: id,
        message,
      });
    } catch {}
    try {
      onConflict(message);
    } catch {
      // A diagnostic listener cannot veto another Extension's registration.
    }
  };
  const conflict = (providerId: string, winnerExtensionId: string) => {
    if (phase === "setup") {
      stagedConflicts.push({ providerId, winnerExtensionId });
    } else {
      emitConflict(providerId, winnerExtensionId);
    }
    return { status: "skipped", reason: "provider_conflict" } as const;
  };
  // One provider id never changes kind through a registration call or the wrong unregistration.
  const wrongKind = (kind: Kind) =>
    reject({
      code: "invalid_declaration",
      path: SURFACES[kind].idPath,
      message: `This Extension already uses the provider id for ${SURFACES[kind].other}.`,
    });

  function register<Problem extends ExtensionProviderProblem>(
    kind: Kind,
    validate: (
      directory: ExtensionProviderDirectory,
    ) => { readonly value: ExtensionModelRegistration } | { readonly problem: Problem },
  ) {
    assertActive();
    const { subject, idPath } = SURFACES[kind];
    if (directory === undefined) {
      return reject({
        code: "invalid_declaration",
        message: `${subject} registration is unavailable here.`,
      });
    }
    const validated = validate(directory);
    if ("problem" in validated) return reject(validated.problem);
    const { value } = validated;
    const providerId = value.kind === "physical" ? value.provider.id : value.provider;
    if (phase === "setup") {
      const earlier = registeredDuringSetup.get(providerId);
      if (earlier !== undefined && earlier !== kind) return wrongKind(kind);
      if (earlier !== undefined) {
        return reject({
          code: "duplicate_registration",
          path: idPath,
          message: "Provider id was registered twice during setup.",
        });
      }
      registeredDuringSetup.set(providerId, kind);
    }
    const current = directory.registrationOf(providerId);
    if (current !== undefined && current.owner !== id) return conflict(providerId, current.owner);
    if (current !== undefined && current.kind !== kind) return wrongKind(kind);
    if (phase === "setup") {
      staged.set(providerId, value);
      return { status: "staged" } as const;
    }
    directory.publish(id, new Map([[providerId, value]]));
    return {
      status: "applied",
      change: current === undefined ? "registered" : "replaced",
    } as const;
  }

  function unregister(kind: Kind, providerId: unknown) {
    assertActive();
    const { idPath } = SURFACES[kind];
    if (typeof providerId !== "string" || !isValidProviderId(providerId)) {
      return reject({
        code: "invalid_declaration",
        path: idPath,
        message: "Provider id is invalid.",
      });
    }
    const pending = staged.get(providerId);
    if (pending !== undefined) {
      if (pending.kind !== kind) return wrongKind(kind);
      staged.delete(providerId);
      return { status: "staged" } as const;
    }
    const current = directory?.registrationOf(providerId);
    if (directory === undefined || current === undefined) {
      return { status: "skipped", reason: "not_registered" } as const;
    }
    if (current.owner !== id) {
      return reject({
        code: "not_owner",
        path: idPath,
        message: "Only the owning Extension can unregister this provider.",
      });
    }
    if (current.kind !== kind) return wrongKind(kind);
    directory.publish(id, new Map([[providerId, undefined]]));
    return { status: "applied", change: "removed" } as const;
  }

  return {
    api: {
      registerProvider: (declaration) =>
        register("physical", (target) => target.validate(declaration)),
      unregisterProvider: (providerId) => unregister("physical", providerId),
      registerVirtualModels: (declaration) =>
        register("virtual", (target) => target.validateVirtualModels(declaration)),
      unregisterVirtualModels: (providerId) => unregister("virtual", providerId),
    },
    assertCommittable() {
      if (rejection !== undefined) throw new Error(rejection);
    },
    commit() {
      phase = "committed";
      const conflicts = [...stagedConflicts];
      stagedConflicts.length = 0;
      for (const providerId of staged.keys()) {
        const current = directory?.registrationOf(providerId);
        if (current !== undefined && current.owner !== id) {
          staged.delete(providerId);
          conflicts.push({ providerId, winnerExtensionId: current.owner });
        }
      }
      const changes = new Map(staged);
      staged.clear();
      registeredDuringSetup.clear();
      if (changes.size > 0) directory?.publish(id, changes);
      for (const item of conflicts) emitConflict(item.providerId, item.winnerExtensionId);
    },
    invalidate() {
      phase = "stale";
      staged.clear();
      stagedConflicts.length = 0;
      registeredDuringSetup.clear();
    },
  };
}
