import { afterEach, describe, expect, it } from "bun:test";
import type { LoginDialog, PendingExtensionDialog } from "../src/types.ts";
import { createTestTerminal, KEYS } from "./support/terminal.ts";
import {
  FRAME_COLUMNS,
  hint,
  mountOn,
  prompt,
  recordingHandlers,
  type TestModel,
  unmountTui,
  viewport,
} from "./support/tui.ts";

const COLUMNS = 60;
const FRAME_ROWS = 5;
const URL = `https://openrouter.ai/auth?callback_url=http%3A%2F%2F127.0.0.1%3A54321%2Fcallback&code_challenge=${"c".repeat(43)}&code_challenge_method=S256&state=${"s".repeat(43)}`;
const SIGN_IN: LoginDialog = {
  kind: "signIn",
  loginId: "login-2",
  providerName: "OpenRouter",
  url: URL,
  exchanging: false,
};
const PICKER: LoginDialog = {
  kind: "provider",
  loginId: "login-1",
  command: "login",
  providers: [
    { id: "openrouter", name: "OpenRouter" },
    { id: "other", name: "Other" },
  ],
};

function mount(model: Partial<TestModel>, viewRows = 14) {
  const terminal = createTestTerminal(COLUMNS + FRAME_COLUMNS, viewRows + FRAME_ROWS);
  const { handlers, calls } = recordingHandlers();
  const tui = mountOn(terminal, { sessionView: [], ...model }, handlers, {}, {});
  return { tui, terminal, calls, text: () => viewport(terminal).join("\n") };
}

// The URL as the rows of the dialog show it, joined again.
const shownUrl = (terminal: Parameters<typeof viewport>[0]) => {
  const rows = viewport(terminal).map((row) => row.replace(/^│ ?| *│$/g, ""));
  const first = rows.findIndex((row) => row.startsWith("https://"));
  const last = rows.findIndex((row) => row.startsWith("From another"));
  return rows.slice(first, last === -1 ? undefined : last).join("");
};

afterEach(unmountTui);

describe("the provider list of /login and /logout", () => {
  it("answers with the provider's id at once, though the person has just typed", async () => {
    const { tui, terminal, calls, text } = mount({ loginDialog: PICKER });
    await tui.flush();
    expect(text()).toContain("Sign in to");
    expect(text()).toContain("OpenRouter");
    await terminal.press(KEYS.down, KEYS.enter, KEYS.enter);
    await tui.flush();
    expect(calls).toEqual([{ id: "login.resolve", args: { loginId: "login-1", value: "other" } }]);
    expect(text()).not.toContain("Sign in to");
  });

  it("names /logout", async () => {
    const { tui, text } = mount({ loginDialog: { ...PICKER, command: "logout" } });
    await tui.flush();
    expect(text()).toContain("Sign out of");
  });
});

describe("the sign-in dialog", () => {
  it("shows the whole URL as a link, the code field and its keys", async () => {
    const { tui, terminal, text } = mount({ loginDialog: SIGN_IN });
    await tui.flush();
    expect(text()).toContain("Sign in to OpenRouter");
    expect(shownUrl(terminal)).toBe(URL);
    expect(text()).toContain("› code or URL");
    expect(hint(terminal)).toBe("Enter send code · Esc cancel");
    expect(terminal.takeOutput()).toContain(`\u001b]8;;${URL}\u0007`);
  });

  it("sends the code, clears the field and stays open for another try", async () => {
    const { tui, terminal, calls, text } = mount({ loginDialog: SIGN_IN });
    await terminal.press(KEYS.enter);
    expect(calls).toEqual([]);
    await terminal.press("bad-code", KEYS.enter);
    await tui.flush();
    expect(calls).toEqual([
      { id: "login.resolve", args: { loginId: "login-2", value: "bad-code" } },
    ]);
    expect(text()).not.toContain("bad-code");

    tui.update({
      sessionView: [],
      loginDialog: { ...SIGN_IN, problem: "OpenRouter refused the code (HTTP 403)." },
    });
    await tui.flush();
    expect(text()).toContain("OpenRouter refused the code (HTTP 403).");
    await terminal.press("\u001b[200~good-code\n\u001b[201~", KEYS.enter);
    await tui.flush();
    expect(calls.at(-1)).toEqual({
      id: "login.resolve",
      args: { loginId: "login-2", value: expect.stringMatching(/^good-code\s*$/) },
    });
  });

  it("sends nothing while a code is checked", async () => {
    const { tui, terminal, calls, text } = mount({ loginDialog: { ...SIGN_IN, exchanging: true } });
    await terminal.press("late", KEYS.enter);
    await tui.flush();
    expect(text()).toContain("Checking the code…");
    expect(text()).toContain("› late");
    expect(calls).toEqual([]);
  });

  it.each([
    ["Esc", KEYS.escape],
    ["Ctrl+C", KEYS.ctrlC],
  ])("cancels with %s and gives the keys back to the Prompt", async (_name, key) => {
    const { tui, terminal, calls, text } = mount({ loginDialog: SIGN_IN });
    await terminal.press(key);
    await tui.flush();
    expect(calls).toEqual([{ id: "login.resolve", args: { loginId: "login-2", value: null } }]);
    expect(text()).not.toContain("Sign in to OpenRouter");
    tui.update({ sessionView: [] });
    await terminal.press("hi");
    await tui.flush();
    expect(prompt(terminal)).toBe("› hi");
  });

  it("never shows a part of the URL on a terminal that is too small", async () => {
    const { tui, terminal, text } = mount({ loginDialog: SIGN_IN }, 5);
    await tui.flush();
    expect(text()).toContain("Enlarge the terminal to see the sign-in URL.");
    expect(text()).not.toContain("https://");
    expect(text()).toContain("› code or URL");
    terminal.resize(COLUMNS + FRAME_COLUMNS, 14 + FRAME_ROWS);
    await tui.flush();
    expect(shownUrl(terminal)).toBe(URL);
  });

  it("gives up the instructions before the URL", async () => {
    const { tui, terminal, text } = mount({ loginDialog: SIGN_IN }, 8);
    await tui.flush();
    expect(shownUrl(terminal)).toContain(URL);
    expect(text()).toContain("› code or URL");
  });

  it("keeps the keys when an Extension Dialog arrives, which waits for its turn", async () => {
    const extension: PendingExtensionDialog = {
      dialogId: "dialog-1",
      extensionId: "git",
      kind: "input",
      title: "Sign in to OpenRouter?",
    };
    const { tui, terminal, calls, text } = mount({ loginDialog: SIGN_IN });
    await tui.flush();
    tui.update({ sessionView: [], loginDialog: SIGN_IN, pendingDialogs: [extension] });
    await tui.flush();
    expect(text()).toContain("› code or URL");
    await terminal.press("code", KEYS.enter);
    expect(calls.map((call) => call.id)).toEqual(["login.resolve"]);
    tui.update({ sessionView: [], pendingDialogs: [extension] });
    await tui.flush();
    expect(text()).toContain("Sign in to OpenRouter?");
  });
});

const API_KEY = { kind: "apiKey", loginId: "key", providerName: "Google" } as const;
it("masks typed and pasted key material in every terminal write", async () => {
  const { tui, terminal, calls, text } = mount({ loginDialog: API_KEY });
  await tui.flush();
  expect(text()).toContain("API key");
  await terminal.press("secret", "\u001b[200~paste-key\n\u001b[201~");
  await tui.flush();
  expect(text()).toContain("•••••••••••••••");
  await terminal.press(KEYS.enter);
  await tui.flush();
  expect(calls).toEqual([
    { id: "login.resolve", args: { loginId: "key", value: "secretpaste-key " } },
  ]);
  expect(terminal.takeOutput()).not.toMatch(/secret|paste-key/);
});

it.each([
  ["Esc", KEYS.escape],
  ["Ctrl+C", KEYS.ctrlC],
])("discards the masked API key on %s", async (_name, key) => {
  const { tui, terminal, calls } = mount({ loginDialog: API_KEY });
  await terminal.press("discard-secret");
  await tui.flush();
  await terminal.press(key);
  tui.update({ sessionView: [] });
  await terminal.press("next");
  await tui.flush();
  expect(prompt(terminal)).toBe("› next");
  expect(calls).toEqual([{ id: "login.resolve", args: { loginId: "key", value: null } }]);
  expect(terminal.takeOutput()).not.toContain("discard-secret");
});

it("offers API key entry alongside browser sign-in and defaults replacement to cancel", async () => {
  const { tui, terminal, calls, text } = mount({
    loginDialog: { ...API_KEY, kind: "method", providerName: "OpenRouter" },
  });
  await tui.flush();
  expect(text()).toContain("Open browser");
  expect(text()).toContain("Enter API key");
  await terminal.press(KEYS.down, KEYS.enter);
  expect(calls.at(-1)?.args).toEqual({ loginId: "key", value: "api_key" });
  tui.update({
    sessionView: [],
    loginDialog: {
      kind: "replace",
      loginId: "replace",
      providerName: "OpenRouter",
      replacing: "oauth",
    },
  });
  await tui.flush();
  expect(text()).toContain("Replace the saved OAuth sign-in for OpenRouter?");
  await terminal.press(KEYS.enter);
  expect(calls.at(-1)?.args).toEqual({ loginId: "replace", value: "cancel" });
});
