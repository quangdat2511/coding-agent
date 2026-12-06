// Formatters for usage figures (ADR 0004 §10), published as `@coding-agent/tui/format` and
// re-exported by the main entry. This module imports neither Ink nor React, so the headless path
// can format its usage line without loading the renderer.

// The thresholds sit where rounding would otherwise show "10.0k" or "1000k" (CDA-129).
export function formatTokens(count: number): string {
  if (count < 1_000) return String(count);
  if (count < 9_950) return `${(count / 1_000).toFixed(1)}k`;
  if (count < 999_500) return `${Math.round(count / 1_000)}k`;
  if (count < 9_950_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

// How long ago `then` was, as the Session picker shows a Session's last activity (ADR 0009 §8.5,
// §9.6): "now", "12m ago", "2h ago", "3d ago", "2w ago", "5mo ago" or "1y ago", each rounded down.
// A time after `now`, from a clock that moved back, reads as "now".
export function formatAge(then: number, now: number): string {
  const elapsed = Math.max(0, now - then);
  if (elapsed < MINUTE_MS) return "now";
  if (elapsed < HOUR_MS) return `${Math.floor(elapsed / MINUTE_MS)}m ago`;
  if (elapsed < DAY_MS) return `${Math.floor(elapsed / HOUR_MS)}h ago`;
  const days = Math.floor(elapsed / DAY_MS);
  if (days < 7) return `${days}d ago`;
  if (days < 30) return `${Math.floor(days / 7)}w ago`;
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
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
