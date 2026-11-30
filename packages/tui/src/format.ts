// Formatters for usage figures, shared by the Full-screen TUI and the headless usage line. This
// module is the `@coding-agent/tui/format` entry (ADR 0004 §10): it imports neither Ink nor React,
// so the headless path can format its usage line without loading the renderer.

// The thresholds sit where rounding would otherwise show "10.0k" or "1000k" (CDA-129).
export function formatTokens(count: number): string {
  if (count < 1_000) return String(count);
  if (count < 9_950) return `${(count / 1_000).toFixed(1)}k`;
  if (count < 999_500) return `${Math.round(count / 1_000)}k`;
  if (count < 9_950_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

// The precision follows the amount, so small and large costs both read well (CDA-129).
export function formatCost(usd: number): string {
  if (usd === 0) return "$0.00";
  if (usd < 0.0001) return "<$0.0001";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  if (usd < 100) return `$${usd.toFixed(2)}`;
  return `$${Math.round(usd)}`;
}
