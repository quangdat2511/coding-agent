// The TUI's colors, as Ink names them. They are the terminal's own palette colors, so the person's
// theme decides how they look. Every state they mark is spelled out in words too, because colors
// depend on the terminal.
//
// Contradicts ADR 0004 §5 until CDA-179: no color gate turns these colors off yet. Ink and chalk
// read no NO_COLOR, so NO_COLOR=1 still gets them, and so do CI services such as GitHub Actions.
// chalk already turns them off for TERM=dumb. CDA-179 adds the gate, which every color here must
// pass.

// Notices in the Session view and in the bottom border, the waiting run state, and the WAIT badge
// of the Queue strip.
export const AMBER = "yellow";
// The STEER badge of the Queue strip.
export const VIOLET = "magenta";
// The NEXT badge of the Queue strip.
export const AQUA = "cyan";
// The idle run state.
export const GREEN = "green";
// The running run state.
export const BLUE = "blue";
