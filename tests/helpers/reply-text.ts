import type { ToolContent } from "../../src/mcp/result.js";

/** The text of a reply block. Fails for an image, which a test asks for by its type instead. */
export function textOf(block: ToolContent | undefined): string {
  if (block?.type !== "text") throw new Error(`expected a text block, got ${block?.type ?? "none"}`);
  return block.text;
}
