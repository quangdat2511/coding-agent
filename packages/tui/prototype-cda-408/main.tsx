// PROTOTYPE (CDA-408): Interactive Ink viewer for Frame footer & status variants.
// Run from repo root:
//   bun packages/tui/prototype-cda-408/main.tsx
//   bun packages/tui/prototype-cda-408/main.tsx --variant=C --width=80

import { Box, render, Text, useApp, useInput, useStdout } from "ink";
import { useEffect, useState } from "react";
import { innerColumns, ProtoFrame, protoFrameLayout, resolveFooterRow } from "./layout.tsx";
import { SCENES, VARIANT_INFO, VARIANTS, type Variant } from "./scenes.ts";

const WIDTH_PRESETS = [120, 80, 50, 0] as const; // 0 = actual terminal width
const HEIGHT_PRESETS = [14, 8, 6] as const;

function parseInitialArgs(): { variant: Variant; widthIdx: number; sceneIdx: number } {
  let variant: Variant = "A";
  let widthIdx = 1; // default 80-col
  let sceneIdx = 0;
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith("--variant=")) {
      const v = arg.slice("--variant=".length).toUpperCase();
      if (v === "A" || v === "B" || v === "C") variant = v;
    } else if (arg.startsWith("--width=")) {
      const w = Number(arg.slice("--width=".length));
      const idx = WIDTH_PRESETS.indexOf(w as (typeof WIDTH_PRESETS)[number]);
      if (idx >= 0) widthIdx = idx;
    } else if (arg.startsWith("--scene=")) {
      const s = arg.slice("--scene=".length);
      const idx = SCENES.findIndex((sc) => sc.id === s);
      if (idx >= 0) sceneIdx = idx;
    }
  }
  return { variant, widthIdx, sceneIdx };
}

function App() {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const initial = parseInitialArgs();

  const [variantIdx, setVariantIdx] = useState(VARIANTS.indexOf(initial.variant));
  const [sceneIdx, setSceneIdx] = useState(initial.sceneIdx);
  const [widthIdx, setWidthIdx] = useState(initial.widthIdx);
  const [heightIdx, setHeightIdx] = useState(0);
  const [spinner, setSpinner] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => setSpinner((n) => (n + 1) % 10), 80);
    return () => clearInterval(timer);
  }, []);

  useInput((input, key) => {
    if (input === "q" || key.escape || (key.ctrl && input === "c")) {
      exit();
      return;
    }
    if (key.leftArrow) {
      setVariantIdx((i) => (i - 1 + VARIANTS.length) % VARIANTS.length);
    } else if (key.rightArrow || input === "v") {
      setVariantIdx((i) => (i + 1) % VARIANTS.length);
    } else if (key.upArrow) {
      setSceneIdx((i) => (i - 1 + SCENES.length) % SCENES.length);
    } else if (key.downArrow || input === "s") {
      setSceneIdx((i) => (i + 1) % SCENES.length);
    } else if (input === "w") {
      setWidthIdx((i) => (i + 1) % WIDTH_PRESETS.length);
    } else if (input === "h") {
      setHeightIdx((i) => (i + 1) % HEIGHT_PRESETS.length);
    }
  });

  const variant = VARIANTS[variantIdx] ?? "A";
  const scene = SCENES[sceneIdx] ?? SCENES[0]!;
  const termCols = stdout.columns || 120;
  const presetWidth = WIDTH_PRESETS[widthIdx] ?? 80;
  const simCols = presetWidth === 0 ? termCols : Math.min(presetWidth, termCols);
  const simRows = HEIGHT_PRESETS[heightIdx] ?? 14;
  const inner = innerColumns(simCols);
  const resolved = resolveFooterRow(scene, inner, variant);
  const layout = protoFrameLayout(simRows, {
    variant,
    promptRows: 1,
    queueRows: (scene.queueSteer > 0 ? 1 : 0) + (scene.queueNext > 0 ? 1 : 0),
    widgetRows: scene.widgets.length,
    hasStatuses: scene.statuses.length > 0,
  });

  const info = VARIANT_INFO[variant];
  const widthLabel = presetWidth === 0 ? `term (${simCols})` : `${simCols}-col`;

  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <Text bold color="cyan">
          {`PROTOTYPE CDA-408  ·  Variant ${variant}: ${info.name}`}
        </Text>
        <Text dimColor>{info.summary}</Text>
        <Text>
          <Text color="yellow">{`State [${sceneIdx + 1}/${SCENES.length}]: `}</Text>
          <Text>{scene.label}</Text>
        </Text>
        <Text dimColor>
          {`Viewport: ${widthLabel} × ${simRows} rows (inner ${inner}) · Footer tier: [${resolved.tier}] · Layout: view=${layout.sessionViewHeight} widgets=${layout.widgets} footer=${layout.footerRows} extStatus=${layout.extStatusRow ? 1 : 0}`}
        </Text>
      </Box>

      <ProtoFrame
        scene={scene}
        variant={variant}
        columns={simCols}
        rows={simRows}
        spinnerIndex={spinner}
      />

      <Box>
        <Text inverse>
          {` ←/→ Variant (${variant}) · ↑/↓ State (${sceneIdx + 1}/${SCENES.length}) · w Width (${widthLabel}) · h Height (${simRows}) · q Quit `}
        </Text>
      </Box>
    </Box>
  );
}

render(<App />);
