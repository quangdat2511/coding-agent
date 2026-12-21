# Prototype: the Project Trust dialog

Throwaway prototype for the Jira ticket "Prototype the Project Trust dialog in the Full-screen TUI". This branch is never merged.

Run it from the repository root:

```sh
bun packages/tui/prototype-cda-472/trust-dialog.ts
```

The script writes six screens to `out/`, one for each variant at 120, 80 and 50 columns.

- Variant A mounts the real TUI and shows the existing select Extension Dialog with trust text.
- Variant B is a text mockup of a dedicated Trust dialog with a body that lists the Repository Root and the files found.

## Findings

- Variant A shows no file paths, cuts the option descriptions at 50 columns, and says "Esc dismiss". The Prompt stays visible, so the person can think that typing works. It also needs a fake `extensionId`.
- Variant B shows what will run. The body uses 11 rows for three resources, so it needs a limit.

## Kept

Variant B, with these changes for the build:

- The body wraps long lines and never cuts them.
- Each resource lists at most 3 paths, then "+N more".
- Below 80 columns, the options drop their descriptions.
- The cursor starts on "Do not trust", so a reflexive Enter never loads repository code.
- The key hint reads "Up/Down move · Enter choose · Esc decide later", in the words the other dialogs use.
