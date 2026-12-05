const MINUTE_MS = 60_000;

// How long before `now` the time `then` was, in whole minutes, hours or days. Under a minute it is
// "now", as is a time ahead of `now`, such as one written by a host whose clock runs fast.
export function relativeTime(then: number, now: number): string {
  const minutes = Math.floor((now - then) / MINUTE_MS);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}
