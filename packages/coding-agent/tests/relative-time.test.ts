import { describe, expect, it } from "bun:test";
import { relativeTime } from "../src/relative-time.ts";

const NOW = Date.parse("2026-12-05T12:00:00.000Z");
const before = (ms: number) => relativeTime(NOW - ms, NOW);

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("a relative time", () => {
  it("is now under a minute, and for a time ahead of the clock", () => {
    expect(before(59 * SECOND)).toBe("now");
    expect(before(-5 * MINUTE)).toBe("now");
  });

  it("counts whole minutes under an hour", () => {
    expect(before(MINUTE)).toBe("1m ago");
    expect(before(HOUR - SECOND)).toBe("59m ago");
  });

  it("counts whole hours under a day", () => {
    expect(before(HOUR)).toBe("1h ago");
    expect(before(DAY - SECOND)).toBe("23h ago");
  });

  it("counts whole days from then on", () => {
    expect(before(DAY)).toBe("1d ago");
    expect(before(400 * DAY + 23 * HOUR)).toBe("400d ago");
  });
});
