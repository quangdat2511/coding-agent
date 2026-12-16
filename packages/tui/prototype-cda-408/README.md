# PROTOTYPE: Upgraded Frame Footer & Status Layout (CDA-408)

Throwaway code on branch `prototype/cda-408-frame-footer-status`. Never merges into `main`.

Validates readability, narrowing ergonomics, and short-terminal drop order of the upgraded bordered
`Frame` footer & status layout across widths (`120`, `80`, `50` cols), heights (`14`, `9`, `7`, `6`,
`5` rows), and 8 representative states before locking ADR `#17 Keybindings and status`.

## Run it

From the repository root on this branch:

```bash
# Interactive viewer (live spinner, switch variants / states / widths / heights)
bun packages/tui/prototype-cda-408/main.tsx
bun packages/tui/prototype-cda-408/main.tsx --variant=C --width=80 --scene=working-msg

# Regenerate static snapshots (120 / 80 / 50 cols + short terminal drop order)
bun packages/tui/prototype-cda-408/snapshot.tsx
```

Controls in `main.tsx`:
- `←` / `→` (or `v`): cycle variants (`A`, `B`, `C`)
- `↑` / `↓` (or `s`): cycle 8 states (`idle`, `running`, `working-msg`, `compacting`, `queue-active`, `oauth-non-reasoning`, `ext-statuses-warning`, `ctx-error`)
- `w`: cycle viewport width (`120`, `80`, `50`, actual terminal width)
- `h`: cycle viewport height (`14`, `8`, `6` rows)
- `q` / `Esc`: quit

## Variants

- **A — CDA-407 Baseline (1-row Footer):**
  Top border: `~/root (branch) · session` | run state.
  Footer row: `↑ ↓ R W CH% $[ (sub)] · context N of M (P%) (auto)` | `provider/model • thinking`.
  Conditional Extension Status row (left-aligned, ` · ` joined).
- **B — 2-row Footer (Pi-style Path+Branch):**
  Top border: `session` | run state.
  Footer row 1: `~/root (branch)`.
  Footer row 2: same stats/context/model row as A.
  Conditional Extension Status row (left-aligned).
- **C — Compact Context (`86%/200k`, 1-row Footer):**
  Same 1-row Frame as A, but uses compact Pi-style context (`54%/200k (auto)` → `54%/200k` → `54% (auto)` → `54%`) so `CH%`, `W`, `R`, and `model • thinking` survive longer at 80 and 50 cols; right-aligned Extension Status row.

## Verdict (2026-12-16)

Hybrid of **A** (1-row Frame + left-aligned Extension Status) and **C** (compact context), plus a narrow-terminal cap refinement:

- **Footer & Top border structure (A/C):** Keep the **1-row Footer** directly under the Prompt and keep `~/root (branch) · session.name` on the top border's left (saves 1 vertical row over B and preserves CDA-407's short-terminal drop order).
- **Context format (C):** Adopt compact Pi-style context formatting on the Footer row:
  `<pct>%/<window> [(auto)]` → `<pct>%/<window>` → `<pct>% [(auto)]` → `<pct>%` (preserving `~` for estimated counts, e.g. `~92%/200k (auto)`; without a Context Window, `<tokens> [(auto)]` → `<tokens>`). Keeps `CH%`, `W`, `R`, and `model • thinking` visible much longer at 80 and 50 columns than `context <tokens> of <window> (<pct>%)`.
- **Extension Status row alignment (A/B):** Keep **left-aligned** (` · `-joined, load order → key), consistent with every other row inside the Frame.
- **`setWorkingMessage` cap on narrow terminals:** Tighten the CDA-407 cap from fixed `40` cols to `min(40, floor(borderRightBudget / 2))` so the top border's left side (`~/root (branch) · session`) retains space on 50-col terminals; fall back to `⠋ running · turn N/M` if the message budget drops below 4 cols.
- **Rejected:** B (2-row Footer costs 1 vertical row and drops Extension Status earlier on short terminals) and C's right-aligned Extension Status row.
