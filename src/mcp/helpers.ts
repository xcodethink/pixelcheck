/**
 * Argument coercion + persona resolution shared by MCP tool handlers.
 *
 * Kept as a side-effect-free module so per-tool files can import these
 * without dragging in `server.ts`.
 */

import type { Persona } from "../core/types.js";

/** How a wrong argument looks, for "must be a string, not …". */
function describeArgType(val: unknown): string {
  if (Array.isArray(val)) return "a list";
  if (typeof val === "object") return "an object";
  return `a ${typeof val}`;
}

/**
 * Read a required, non-empty string argument. The error says which of the
 * three went wrong (missing, wrong type, empty) and that the call must be
 * fixed: sending it again unchanged fails the same way.
 */
export function requireString(val: unknown, name: string): string {
  if (typeof val === "string" && val.length > 0) return val;
  const problem =
    val === undefined || val === null
      ? `\`${name}\` is required (a string)`
      : typeof val !== "string"
        ? `\`${name}\` must be a string, not ${describeArgType(val)}`
        : `\`${name}\` must not be empty`;
  throw new Error(`Invalid arguments: ${problem}. Fix the call; sending it again unchanged fails the same way.`);
}

/**
 * Resolve a persona id to a Persona object, falling back to a sensible
 * default (first US desktop, else first available) when no id is given
 * or the requested id doesn't exist.
 */
export function resolvePersona(
  personas: Map<string, Persona>,
  id: string | undefined,
): Persona {
  if (id && personas.has(id)) return personas.get(id)!;
  for (const [, p] of personas) {
    if (p.country === "US" && p.device_class === "desktop") return p;
  }
  const first = personas.values().next();
  if (first.done) throw new Error("no personas available");
  return first.value;
}
