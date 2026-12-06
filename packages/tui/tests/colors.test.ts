import { describe, expect, it } from "bun:test";
import { stylingAllowed, TONE_COLOR } from "../src/colors.ts";

const TERMINAL = { isTTY: true };

describe("the styling gate", () => {
  it("lets a terminal with an empty environment through", () => {
    expect(stylingAllowed(TERMINAL, {})).toBe(true);
    expect(stylingAllowed(TERMINAL, { TERM: "xterm-256color" })).toBe(true);
  });

  it("closes for a stdout that is no terminal", () => {
    expect(stylingAllowed({ isTTY: false }, {})).toBe(false);
    expect(stylingAllowed({}, {})).toBe(false);
  });

  it("closes for a NO_COLOR that is not empty, however it is set", () => {
    expect(stylingAllowed(TERMINAL, { NO_COLOR: "1" })).toBe(false);
    expect(stylingAllowed(TERMINAL, { NO_COLOR: "0" })).toBe(false);
    expect(stylingAllowed(TERMINAL, { NO_COLOR: " " })).toBe(false);
    expect(stylingAllowed(TERMINAL, { NO_COLOR: "" })).toBe(true);
  });

  it("closes for TERM=dumb", () => {
    expect(stylingAllowed(TERMINAL, { TERM: "dumb" })).toBe(false);
  });

  it("closes in a CI service, which is CI or CONTINUOUS_INTEGRATION set to something but 0 or false", () => {
    expect(stylingAllowed(TERMINAL, { CI: "true" })).toBe(false);
    expect(stylingAllowed(TERMINAL, { CI: "1" })).toBe(false);
    expect(stylingAllowed(TERMINAL, { CI: "" })).toBe(false);
    expect(stylingAllowed(TERMINAL, { CONTINUOUS_INTEGRATION: "true" })).toBe(false);
    expect(stylingAllowed(TERMINAL, { CI: "0" })).toBe(true);
    expect(stylingAllowed(TERMINAL, { CI: "false" })).toBe(true);
  });

  it("is not opened by FORCE_COLOR", () => {
    expect(stylingAllowed(TERMINAL, { NO_COLOR: "1", FORCE_COLOR: "1" })).toBe(false);
    expect(stylingAllowed(TERMINAL, { CI: "true", FORCE_COLOR: "3" })).toBe(false);
    expect(stylingAllowed({ isTTY: false }, { FORCE_COLOR: "1" })).toBe(false);
    expect(stylingAllowed(TERMINAL, { FORCE_COLOR: "1" })).toBe(true);
  });
});

describe("the tone mapping", () => {
  it("names ANSI colors, never a hex or RGB value, so every color depth takes them", () => {
    expect(TONE_COLOR).toEqual({
      added: "green",
      removed: "red",
      meta: "gray",
      accent: "blue",
      warning: "yellow",
      error: "redBright",
    });
  });
});
