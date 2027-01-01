import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { loginOverlay } from "../src/extension-ui.ts";
import * as loginDialog from "../src/login-dialog.ts";
import { type LoginChoiceDialog, loginChoice } from "../src/login-dialog.ts";

const packageRoot = join(import.meta.dir, "..");

// `coding-agent auth login` asks with these words too (CDA-626), so they are pinned here.
const DIALOGS: readonly [LoginChoiceDialog, ReturnType<typeof loginChoice>][] = [
  [
    {
      kind: "provider",
      loginId: "sign-in-provider",
      command: "login",
      providers: [
        { id: "openrouter", name: "OpenRouter" },
        { id: "xai", name: "xAI" },
      ],
    },
    {
      title: "Sign in to",
      options: [
        { label: "OpenRouter", value: "openrouter" },
        { label: "xAI", value: "xai" },
      ],
    },
  ],
  [
    {
      kind: "provider",
      loginId: "sign-out-provider",
      command: "logout",
      providers: [{ id: "openrouter", name: "OpenRouter" }],
    },
    { title: "Sign out of", options: [{ label: "OpenRouter", value: "openrouter" }] },
  ],
  [
    { kind: "method", loginId: "method", providerName: "OpenRouter" },
    {
      title: "Sign in to OpenRouter",
      options: [
        { label: "Open browser", value: "oauth" },
        { label: "Enter API key", value: "api_key" },
      ],
    },
  ],
  ...(
    [
      ["api_key", "API key"],
      ["oauth", "OAuth sign-in"],
      ["invalid", "invalid sign-in"],
    ] as const
  ).map(([replacing, previous]): [LoginChoiceDialog, ReturnType<typeof loginChoice>] => [
    { kind: "replace", loginId: `replace-${replacing}`, providerName: "OpenRouter", replacing },
    {
      title: `Replace the saved ${previous} for OpenRouter?`,
      options: [
        { label: "Cancel", value: "cancel" },
        { label: `Replace saved ${previous}`, value: "replace" },
      ],
    },
  ]),
];

describe("loginChoice", () => {
  for (const [dialog, words] of DIALOGS) {
    it(`gives the words of the ${dialog.loginId} dialog, which the TUI overlay shows`, () => {
      expect(loginChoice(dialog)).toEqual(words);
      expect(loginOverlay(dialog)).toEqual({
        kind: "select",
        dialogId: `login/${dialog.loginId}`,
        loginId: dialog.loginId,
        ...words,
      });
    });
  }
});

describe("the @coding-agent/tui/login-dialog entry", () => {
  it("resolves from a dependent package and exports only loginChoice", () => {
    const dependent = join(packageRoot, "..", "coding-agent");

    expect(Bun.resolveSync("@coding-agent/tui/login-dialog", dependent)).toBe(
      join(packageRoot, "src", "login-dialog.ts"),
    );
    expect(Object.keys(loginDialog)).toEqual(["loginChoice"]);
  });
});
