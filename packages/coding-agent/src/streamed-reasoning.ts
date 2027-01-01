export function appendReasoning(
  text: string | undefined,
  delta: string,
  continuesBlock: boolean,
): string {
  if (continuesBlock) return (text ?? "") + delta;
  const earlierBlocks = (text ?? "").trimEnd();
  return earlierBlocks === "" ? delta : `${earlierBlocks}\n\n${delta}`;
}
