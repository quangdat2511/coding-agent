// Run by extension-widget.test.ts in a child process with FORCE_COLOR=1, for the reason
// color-probe.ts gives. It draws one Extension Widget with a line in each tone under each
// environment the styling gate reads and prints the palette color of each line as JSON, per
// environment.
import { writeSync } from "node:fs";
import type { ExtensionTone } from "../../src/types.ts";
import { colorOf, createTestTerminal } from "./terminal.ts";
import { mountOn, unmountTui } from "./tui.ts";

const ENVIRONMENTS: Record<string, NodeJS.ProcessEnv> = {
  terminal: {},
  noColor: { NO_COLOR: "1" },
  dumb: { TERM: "dumb" },
  ci: { CI: "true" },
  // FORCE_COLOR reaches chalk in this process, and the gate still has the last word.
  forcedInCi: { CI: "true", FORCE_COLOR: "1" },
};

const TONES: readonly ExtensionTone[] = ["added", "removed", "meta", "accent", "warning", "error"];

const result: Record<string, Record<string, number | null>> = {};
for (const [name, env] of Object.entries(ENVIRONMENTS)) {
  const terminal = createTestTerminal(60, 20);
  const tui = mountOn(
    terminal,
    {
      sessionView: [],
      widgets: [
        {
          extensionId: "ext",
          key: "k",
          lines: [
            ...TONES.map((tone) => [{ text: `${tone}-tone`, tone }]),
            [{ text: "plain-tone" }],
            // Overflow draws its count in the meta tone.
            ...Array.from({ length: 6 }, (_, index) => [{ text: `extra ${index}` }]),
          ],
        },
      ],
    },
    undefined,
    {},
    { env },
  );
  await tui.flush();
  result[name] = {
    ...Object.fromEntries(TONES.map((tone) => [tone, colorOf(terminal, `${tone}-tone`)])),
    plain: colorOf(terminal, "plain-tone"),
    more: colorOf(terminal, "… 4 more"),
  };
  await unmountTui();
}
writeSync(1, `${JSON.stringify(result)}\n`);
