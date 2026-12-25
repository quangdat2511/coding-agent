import { describe, expect, it } from "bun:test";
import { Type as TypeboxType } from "typebox";
import type {
  CacheWarmingAction,
  CacheWarmingDecisionEvent,
  CacheWarmingDecisionEventResult,
  ExecuteContext,
  ExtensionAPI,
  ExtensionCommandActionResult,
  ExtensionCommandCompletionItem,
  ExtensionCommandContext,
  ExtensionCommandOptions,
  ExtensionContext,
  ExtensionDefinition,
  ExtensionDialogOptions,
  ExtensionEntry,
  ExtensionFactory,
  ExtensionMessageInput,
  ExtensionNotifyLevel,
  ExtensionProviderDeclaration,
  ExtensionProviderProblem,
  ExtensionProviderUpdate,
  ExtensionRoutingCallError,
  ExtensionRoutingCallRequest,
  ExtensionRoutingModel,
  ExtensionSelectOption,
  ExtensionSendMessageOptions,
  ExtensionSessionStore,
  ExtensionShortcutOptions,
  ExtensionStyledLine,
  ExtensionStyledSpan,
  ExtensionSystemPromptContext,
  ExtensionSystemPromptReason,
  ExtensionSystemPromptSection,
  ExtensionTone,
  ExtensionToolDefinition,
  ExtensionToolExecuteContext,
  ExtensionToolPrepareContext,
  ExtensionToolRenderResultOptions,
  ExtensionToolWrapper,
  ExtensionUIContext,
  ExtensionVirtualModelRoutingResult,
  ExtensionVirtualModelsDeclaration,
  ExtensionVirtualModelsProblem,
  ExtensionVirtualModelsUpdate,
  InputEvent,
  InputEventResult,
  InputKind,
  JsonValue,
  PathResolution,
  PreparedCall,
  PrepareOutcome,
  RepoPath,
  ResourcesDiscoverEvent,
  ResourcesDiscoverEventResult,
  ResourcesDiscoverReason,
  RunEvent,
  SessionShutdownEvent,
  SessionShutdownReason,
  SessionStartEvent,
  SessionStartReason,
  Static,
  TObject,
  ToolCallEvent,
  ToolCallEventResult,
  ToolErrorCode,
  ToolMutation,
  ToolOutcome,
  ToolProgress,
  TSchema,
  WorkspaceResolver,
  WrappedToolBase,
} from "../../src/extensions/public.ts";
import * as sdk from "../../src/extensions/public.ts";
import * as rootEntry from "../../src/index.ts";

describe("Extensions public SDK (ADR 0011 §8)", () => {
  it("exports exactly two runtime values: defineExtension and Type", () => {
    expect(Object.keys(sdk).sort()).toEqual(["Type", "defineExtension"]);
    expect(typeof sdk.defineExtension).toBe("function");
    expect(sdk.Type).toBe(TypeboxType);
  });

  it("keeps the root package entry point free of extension SDK exports", () => {
    expect("defineExtension" in rootEntry).toBe(false);
    expect("Type" in rootEntry).toBe(false);
  });

  it("returns an ExtensionFactory unchanged from defineExtension", () => {
    const factory: ExtensionFactory = (api: ExtensionAPI) => {
      api.on("session_start", (_event: SessionStartEvent, _ctx: ExtensionContext) => undefined);
    };

    const result: ExtensionFactory = sdk.defineExtension(factory);
    expect(result).toBe(factory);
  });

  it("returns an ExtensionDefinition unchanged from defineExtension", () => {
    const definition: ExtensionDefinition = {
      id: "my-extension",
      replaces: ["builtin:mcp"],
      setup(api: ExtensionAPI) {
        api.on("session_shutdown", (_event: SessionShutdownEvent, _ctx: ExtensionContext) => {
          return undefined;
        });
      },
    };

    const result: ExtensionDefinition = sdk.defineExtension(definition);
    expect(result).toBe(definition);
  });

  it("supports authoring tools, hooks, shortcuts, and prompt sections with the exported types", () => {
    const parameters = sdk.Type.Object({
      query: sdk.Type.String(),
    });
    type Params = Static<typeof parameters>;

    const tool: ExtensionToolDefinition<typeof parameters> = {
      name: "search_notes",
      description: "Search notes",
      parameters,
      mutation: "read_only",
      promptSnippet: "Search project notes",
      promptGuidelines: ["Use for note lookup"],
      async prepare(input: Params, _ctx: ExtensionToolPrepareContext) {
        return {
          ok: true,
          prepared: {
            input,
            paths: [],
            summary: `search_notes(${input.query})`,
          },
        };
      },
      async execute(
        prepared: PreparedCall<typeof parameters>,
        _ctx: ExtensionToolExecuteContext,
      ): Promise<ToolOutcome> {
        return { isError: false, content: prepared.input.query };
      },
      renderCall(args: Params): string {
        return `search_notes ${args.query}`;
      },
      renderResult(
        _details: Readonly<Record<string, JsonValue>> | undefined,
        options: ExtensionToolRenderResultOptions,
      ): readonly ExtensionStyledLine[] {
        const span: ExtensionStyledSpan = {
          text: options.isError ? "failed" : "ok",
          tone: options.isError ? "error" : "added",
        };
        return [[span]];
      },
    };

    const section: ExtensionSystemPromptSection = {
      id: "notes",
      title: "Notes",
      render(ctx: ExtensionSystemPromptContext): string | undefined {
        const reason: ExtensionSystemPromptReason = ctx.reason;
        return `${ctx.repoRoot}:${reason}`;
      },
    };

    const shortcut: ExtensionShortcutOptions = {
      key: "ctrl+k",
      description: "Open notes",
      handler(ctx: ExtensionContext) {
        const ui: ExtensionUIContext = ctx.ui;
        const store: ExtensionSessionStore = ctx.session;
        const entries: readonly ExtensionEntry[] = store.getEntries("state");
        const level: ExtensionNotifyLevel = "info";
        ui.notify(`entries: ${entries.length}`, level);
      },
    };

    const wrapper = (base: WrappedToolBase): ExtensionToolWrapper => ({
      description: base.description,
      parameters: base.parameters,
      mutation: base.mutation,
      async execute(prepared, ctx) {
        return base.execute(prepared, ctx);
      },
    });

    const inputEvent = { text: "hello", kind: "task" } satisfies InputEvent;
    const inputResult = { action: "continue" } satisfies InputEventResult;
    const toolCallEvent = {
      toolCallId: "tc-1",
      toolName: "search_notes",
      input: { query: "test" },
    } satisfies ToolCallEvent;
    const toolCallResult = { block: true, reason: "denied" } satisfies ToolCallEventResult;
    const dialogOpts = { timeout: 5000 } satisfies ExtensionDialogOptions;
    const selectOpt = { label: "One", value: "1" } satisfies ExtensionSelectOption;
    const warmingAction: CacheWarmingAction = "warm";
    const warmingEvent = {
      warmCost: 0.01,
      missCost: 0.25,
      continuationProbability: 0.15,
      action: warmingAction,
    } satisfies CacheWarmingDecisionEvent;
    const warmingResult = { action: "stop" } satisfies CacheWarmingDecisionEventResult;
    const registerWarmingHook = (api: ExtensionAPI) => {
      api.on("cache_warming_decision", (event) => ({ action: event.action }));
    };

    expect(tool.name).toBe("search_notes");
    expect(section.id).toBe("notes");
    expect(shortcut.key).toBe("ctrl+k");
    expect(typeof wrapper).toBe("function");
    expect(inputEvent.kind).toBe("task");
    expect(inputResult.action).toBe("continue");
    expect(toolCallEvent.toolName).toBe("search_notes");
    expect(toolCallResult.block).toBe(true);
    expect(dialogOpts.timeout).toBe(5000);
    expect(selectOpt.value).toBe("1");
    expect(warmingEvent.action).toBe("warm");
    expect(warmingResult.action).toBe("stop");
    expect(typeof registerWarmingHook).toBe("function");
  });

  it("supports authoring Extension Commands and ExtensionCommandContext with the exported types", () => {
    const completion: ExtensionCommandCompletionItem = {
      value: "staging",
      label: "Staging",
      description: "Deploy to staging",
    };
    const msgInput: ExtensionMessageInput = {
      customType: "deploy.report",
      content: "Deployed staging",
      display: true,
      details: { env: "staging" },
    };
    const sendOpts: ExtensionSendMessageOptions = {
      triggerTurn: true,
      deliverAs: "followUp",
    };
    const command: ExtensionCommandOptions = {
      description: "Deploy to an environment",
      argumentHint: "<env>",
      getArgumentCompletions(prefix: string) {
        return prefix.length === 0 ? [completion] : null;
      },
      async handler(args: string, ctx: ExtensionCommandContext) {
        await ctx.waitForIdle();
        const r1: ExtensionCommandActionResult = await ctx.newSession({ discardFollowUps: true });
        const r2: ExtensionCommandActionResult = await ctx.compact(args);
        const r3: ExtensionCommandActionResult = await ctx.reload();
        const r4: ExtensionCommandActionResult = await ctx.sendUserMessage(args, {
          deliverAs: "steer",
        });
        const r5: ExtensionCommandActionResult = await ctx.sendMessage(msgInput, sendOpts);
        void [r1, r2, r3, r4, r5];
      },
    };

    const factory: ExtensionFactory = (api: ExtensionAPI) => {
      api.registerCommand("deploy", command);
    };

    expect(command.description).toBe("Deploy to an environment");
    expect(command.argumentHint).toBe("<env>");
    expect(typeof factory).toBe("function");
  });

  it("supports authoring resources_discover hooks with the exported types and zero new runtime exports", () => {
    const startupReason: ResourcesDiscoverReason = "startup";
    const reloadReason: ResourcesDiscoverReason = "reload";
    const event = {
      cwd: "/repo",
      reason: startupReason,
    } satisfies ResourcesDiscoverEvent;
    const result = {
      skillPaths: ["./skills", "/opt/shared/skills"],
    } satisfies ResourcesDiscoverEventResult;
    const emptyResult: ResourcesDiscoverEventResult = {};

    const factory: ExtensionFactory = (api: ExtensionAPI) => {
      api.on("resources_discover", (ev, ctx) => {
        const reason: ResourcesDiscoverReason = ev.reason;
        const _runId: string | undefined = ctx.runId;
        return reason === "startup" ? { skillPaths: [ev.cwd] } : undefined;
      });
      api.on("resources_discover", async (ev) => ({
        skillPaths: [ev.cwd],
      }));
      api.on("resources_discover", async () => {
        // void return allowed
      });
    };

    expect(reloadReason).toBe("reload");
    expect(event.cwd).toBe("/repo");
    expect(result.skillPaths).toEqual(["./skills", "/opt/shared/skills"]);
    expect(emptyResult.skillPaths).toBeUndefined();
    expect(typeof factory).toBe("function");
    expect(Object.keys(sdk).sort()).toEqual(["Type", "defineExtension"]);
  });

  it("supports declaring Extension Model Providers with the exported types and zero new runtime exports", () => {
    const declaration: ExtensionProviderDeclaration = {
      id: "company",
      name: "Company Gateway",
      variant: "chat_completions",
      baseUrl: "https://gateway.example.test/v1",
      headers: { "x-client": "coding-agent" },
      apiKeyEnv: "OPENAI_API_KEY",
      models: [{ id: "company-model", contextWindow: 128_000, maxOutputTokens: 8_192 }],
    };
    const problem: ExtensionProviderProblem = {
      code: "credential_not_snapshotted",
      path: "apiKeyEnv",
      message: "Credential name was not captured in the startup snapshot.",
    };
    const updates: readonly ExtensionProviderUpdate[] = [
      { status: "staged" },
      { status: "applied", change: "registered" },
      { status: "skipped", reason: "provider_conflict" },
      { status: "rejected", problems: [problem] },
    ];

    const factory: ExtensionFactory = (api: ExtensionAPI) => {
      const registerResult: ExtensionProviderUpdate = api.registerProvider(declaration);
      const unregisterResult: ExtensionProviderUpdate = api.unregisterProvider(declaration.id);
      void [registerResult, unregisterResult];
    };

    expect(declaration.variant).toBe("chat_completions");
    expect(updates.map(({ status }) => status)).toEqual([
      "staged",
      "applied",
      "skipped",
      "rejected",
    ]);
    expect(typeof factory).toBe("function");
    expect(Object.keys(sdk).sort()).toEqual(["Type", "defineExtension"]);
  });

  it("supports declaring Virtual Models with the exported types", () => {
    const factory: ExtensionFactory = (api: ExtensionAPI) => {
      const declaration: ExtensionVirtualModelsDeclaration = {
        provider: "router",
        models: [
          {
            id: "auto",
            async route({ models, callModel, state, requestedThinkingLevel }) {
              const first: ExtensionRoutingModel | undefined = models[0];
              if (first === undefined) throw new Error("no model");
              const { provider, id } = first.model;
              const request: ExtensionRoutingCallRequest = { model: { provider, id }, prompt: "?" };
              try {
                await callModel(request);
              } catch (error) {
                const { code }: ExtensionRoutingCallError = error as ExtensionRoutingCallError;
                void code;
              }
              const result: ExtensionVirtualModelRoutingResult = {
                provider,
                id,
                state,
                ...(requestedThinkingLevel === undefined
                  ? {}
                  : { thinkingLevel: requestedThinkingLevel }),
              };
              return result;
            },
          },
        ],
      };
      const updates: readonly ExtensionVirtualModelsUpdate[] = [
        api.registerVirtualModels(declaration),
        api.unregisterVirtualModels(declaration.provider),
      ];
      const problems: readonly ExtensionVirtualModelsProblem[] = updates.flatMap((update) =>
        update.status === "rejected" ? update.problems : [],
      );
      void problems;
    };
    expect(typeof factory).toBe("function");
    expect(Object.keys(sdk).sort()).toEqual(["Type", "defineExtension"]);
  });
});

// Compile-time check that every remaining ADR 0011 §8.1 type alias is exported from public.ts.
export type VerifiedPublicTypeExports = readonly [
  ExecuteContext,
  ExtensionTone,
  InputKind,
  PathResolution,
  PrepareOutcome<TObject>,
  RepoPath,
  ResourcesDiscoverEvent,
  ResourcesDiscoverEventResult,
  ResourcesDiscoverReason,
  RunEvent,
  SessionShutdownReason,
  SessionStartReason,
  ToolErrorCode,
  ToolMutation,
  ToolProgress,
  TSchema,
  WorkspaceResolver,
];
