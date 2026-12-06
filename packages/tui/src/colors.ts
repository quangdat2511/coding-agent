import { createContext, useContext } from "react";

// The TUI's colors, as Ink names them. They are the terminal's own palette colors, so the person's
// theme decides how they look. Every state they mark is spelled out in words too, because colors
// depend on the terminal.
//
// Every color passes the styling gate (stylingAllowed) that mountTui evaluates once: where it
// closes, a component draws no color at all (useColor). The gate is the TUI's own, because Ink and
// chalk read no NO_COLOR and treat a CI service as a terminal. chalk still decides the color depth
// and reads FORCE_COLOR, but only for a view the gate let through.

// Notices in the Session view and in the bottom border, the waiting run state, the WAIT badge of
// the Queue strip, and the mark of a Session open in another terminal in the Session picker.
export const AMBER = "yellow";
// The STEER badge of the Queue strip.
export const VIOLET = "magenta";
// The NEXT badge of the Queue strip.
export const AQUA = "cyan";
// The idle run state, and the mark of this Session in the Session picker.
export const GREEN = "green";
// The mark of a Session whose last run was cut off, in the Session picker.
export const RED = "red";
// The running run state.
export const BLUE = "blue";

// What a span of the Session view or of an Extension Widget means. Text with no tone, such as an
// ordinary row, a Tool Call header or a context line of a diff, keeps the terminal's default
// foreground. accent and error are the tones Extensions add (ADR 0011 §5.1); the Session view
// does not use them.
export type Tone = "added" | "removed" | "meta" | "accent" | "warning" | "error";

// The one mapping from a tone to its Ink color, for the Session view, the Extension Widgets and the
// footer of Group 3 to share. Named ANSI colors take the person's terminal theme at every color
// depth. error is the bright red, so an Extension's error does not look like a deleted diff line.
export const TONE_COLOR: Readonly<Record<Tone, string>> = {
  added: GREEN,
  removed: "red",
  meta: "gray",
  accent: BLUE,
  warning: AMBER,
  error: "redBright",
};

// The environment a gate reads: the process's, or a fixture's in tests.
type Environment = Readonly<Record<string, string | undefined>>;

// Whether the TUI may draw colors. Not on a stdout that is no terminal, with a NO_COLOR that is
// not empty (no-color.org), with TERM=dumb or in a CI service, which is any environment that sets
// CI or CONTINUOUS_INTEGRATION to something other than 0 or false, as Ink decides (is-in-ci).
// FORCE_COLOR does not open the gate: it works only on what the gate lets through.
export function stylingAllowed(stdout: { readonly isTTY?: boolean }, env: Environment): boolean {
  if (!stdout.isTTY) {
    return false;
  }
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") {
    return false;
  }
  if (env.TERM === "dumb") {
    return false;
  }
  return !(isSet(env, "CI") || isSet(env, "CONTINUOUS_INTEGRATION"));
}

function isSet(env: Environment, key: string): boolean {
  const value = env[key];
  return value !== undefined && value !== "0" && value !== "false";
}

const StylingContext = createContext(true);
export const StylingProvider = StylingContext.Provider;

// The color to draw, or none when the styling gate is closed.
export function useColor(color: string | undefined): string | undefined {
  return useContext(StylingContext) ? color : undefined;
}
