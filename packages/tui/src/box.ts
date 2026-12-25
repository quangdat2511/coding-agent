// The box an overlay is drawn in over the Session view: the Approval overlay, an Extension Dialog
// and the Trust dialog share it, so a change to the border or the margins reaches them all.
export interface BoxGeometry {
  // The Session view rows the box is drawn over: none, when the terminal has no row for it.
  readonly height: number;
  readonly bordered: boolean;
  // The columns inside the border, and those inside the margins.
  readonly inner: number;
  readonly textColumns: number;
}

// The border's rows and columns, and the columns of margin inside it on each side.
export const BORDER = 1;
export const MARGIN = " ";

// The border takes two rows, so by default it is drawn only when two rows are left inside it.
export function boxGeometry(
  columns: number,
  height: number,
  minBorderedHeight = 2 * BORDER + 2,
): BoxGeometry {
  const bordered = height >= minBorderedHeight;
  const border = bordered ? BORDER : 0;
  const inner = Math.max(1, columns - 2 * border);
  return {
    height: Math.max(0, height),
    bordered,
    inner,
    textColumns: Math.max(1, inner - 2 * MARGIN.length),
  };
}
