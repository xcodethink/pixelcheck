/**
 * MCP tool annotations, derived from each tool's declared side effects.
 *
 * Clients use these to decide whether a call needs the user's approval. The
 * spec's defaults are the cautious ones (`readOnlyHint: false`,
 * `destructiveHint: true`, `openWorldHint: true`), so every field that
 * matters is written out rather than left to default.
 *
 * - A tool that can change state on the page (click, type, submit) is not
 *   read-only and may be destructive.
 * - A tool that opens or fetches pages without acting on them is read-only
 *   and open-world: loading a page is a GET, and the artefacts it writes stay
 *   in PixelCheck's own directory.
 * - A tool that only reads local files is read-only and closed-world.
 *
 * A tool whose effects the list above cannot express sets `annotations` on
 * its definition, and those values win.
 */

import type { ToolDefinition, ToolSideEffect } from "./registry.js";

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
}

export function toolAnnotations(
  sideEffects: readonly ToolSideEffect[],
): ToolAnnotations {
  const openWorld =
    sideEffects.includes("navigation") || sideEffects.includes("network_egress");
  if (sideEffects.includes("state_changing")) {
    return { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
  }
  return { readOnlyHint: true, openWorldHint: openWorld };
}

/** The spec-compliant `Tool` shape sent in `tools/list`. */
export function toMcpTool(
  def: Pick<ToolDefinition, "name" | "description" | "inputSchema" | "shownArgs" | "sideEffects" | "annotations">,
): {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
} {
  return {
    name: def.name,
    description: def.description,
    inputSchema: def.shownArgs ? { ...def.inputSchema, properties: { ...(def.inputSchema.properties as object), ...def.shownArgs } } : def.inputSchema,
    annotations: { ...toolAnnotations(def.sideEffects), ...def.annotations },
  };
}
