import { describe, expect, it } from "bun:test";
import { Type as TypeboxType } from "typebox";
import type {
  ExecuteContext,
  ExtensionAPI,
  ExtensionContext,
  ExtensionDefinition,
  ExtensionDialogOptions,
  ExtensionEntry,
  ExtensionFactory,
  ExtensionNotifyLevel,
  ExtensionSelectOption,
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
  InputEvent,
  InputEventResult,
  InputKind,
  JsonValue,
  PathResolution,
  PreparedCall,
  PrepareOutcome,
  RepoPath,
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

    // Compile-time check that every public type alias is exported and usable.
    const _typeCheck = (
      _tone: ExtensionTone,
      _dialogOpts: ExtensionDialogOptions,
      _selectOpt: ExtensionSelectOption,
      _startReason: SessionStartReason,
      _shutdownReason: SessionShutdownReason,
      _inputKind: InputKind,
      _inputEvent: InputEvent,
      _inputResult: InputEventResult,
      _toolCallEvent: ToolCallEvent,
      _toolCallResult: ToolCallEventResult,
      _execCtx: ExecuteContext,
      _pathRes: PathResolution,
      _prepareOutcome: PrepareOutcome<TObject>,
      _repoPath: RepoPath,
      _runEvent: RunEvent,
      _errorCode: ToolErrorCode,
      _mutation: ToolMutation,
      _progress: ToolProgress,
      _schema: TSchema,
      _workspace: WorkspaceResolver,
    ) => undefined;

    expect(tool.name).toBe("search_notes");
    expect(section.id).toBe("notes");
    expect(shortcut.key).toBe("ctrl+k");
    expect(typeof wrapper).toBe("function");
    expect(typeof _typeCheck).toBe("function");
  });
});
