import type { LoginDialog } from "./types.ts";

// The words of the Login dialogs that offer a choice. The TUI overlay shows them, and
// `coding-agent auth login` asks them in the terminal (ADR 0004, Amendment CDA-626). This module
// imports neither Ink nor React, so the CLI reads it through `@coding-agent/tui/login-dialog`
// without loading the TUI.

export type LoginChoiceDialog = Extract<LoginDialog, { kind: "provider" | "method" | "replace" }>;

export interface LoginChoice {
  readonly title: string;
  readonly options: readonly { readonly label: string; readonly value: string }[];
}

export function loginChoice(dialog: LoginChoiceDialog): LoginChoice {
  switch (dialog.kind) {
    case "provider":
      return {
        title: dialog.command === "login" ? "Sign in to" : "Sign out of",
        options: dialog.providers.map(({ id, name }) => ({ label: name, value: id })),
      };
    case "method":
      return {
        title: `Sign in to ${dialog.providerName}`,
        options: [
          { label: "Open browser", value: "oauth" },
          { label: "Enter API key", value: "api_key" },
        ],
      };
    case "replace": {
      const previous =
        dialog.replacing === "api_key"
          ? "API key"
          : dialog.replacing === "oauth"
            ? "OAuth sign-in"
            : "invalid sign-in";
      return {
        title: `Replace the saved ${previous} for ${dialog.providerName}?`,
        options: [
          { label: "Cancel", value: "cancel" },
          { label: `Replace saved ${previous}`, value: "replace" },
        ],
      };
    }
  }
}
