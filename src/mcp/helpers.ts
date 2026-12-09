/**
 * Argument coercion + persona resolution shared by MCP tool handlers.
 *
 * Kept as a side-effect-free module so per-tool files can import these
 * without dragging in `server.ts`.
 */

import * as fs from "node:fs";
import { loadPersonas, resolvePersonasDir } from "../core/persona.js";
import type { SeePersonaHints } from "../core/primitives/see.js";
import type { Persona } from "../core/types.js";
import { stripAnsi, type ToolResult } from "./result.js";
import { withNotice } from "./startup.js";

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

/** "Known ids: a, b, c." with at most `max` ids, for a persona notice. */
function knownIdsSentence(personas: Map<string, Persona>, max = 20): string {
  const ids = [...personas.keys()].sort();
  if (ids.length === 0) return "No personas are available.";
  const shown = ids.slice(0, max).join(", ");
  const more = ids.length > max ? `, and ${ids.length - max} more` : "";
  return `Known ids: ${shown}${more}. list_personas describes them.`;
}

/**
 * The persona an audit used, plus a notice when it is not the one asked for.
 * An unknown id is not an error: the run goes ahead with the fallback that
 * {@link resolvePersona} picks, as it always has, and the notice says which.
 */
export function resolvePersonaWithNotice(
  personas: Map<string, Persona>,
  id: string | undefined,
): { persona: Persona; notice?: string } {
  const persona = resolvePersona(personas, id);
  if (!id || persona.id === id) return { persona };
  return {
    persona,
    notice:
      `Persona ${quoteId(id)} was not found, so the run used "${persona.id}" instead. ` +
      knownIdsSentence(personas),
  };
}

/** What a page tool knows about its persona, and a notice when the id is unknown. */
export interface PersonaHintsResult {
  /** Undefined when no persona was given. */
  hints?: SeePersonaHints;
  /** Set when a persona was given but not applied. */
  notice?: string;
}

const NO_PERSONA = "so this call used no persona: locale en-US, timezone UTC, and viewport 1280x800 unless the call set one.";

/** The caller's id, quoted and escaped, cut short when it is long. */
function quoteId(id: string): string {
  return JSON.stringify(id.length > 80 ? `${id.slice(0, 79)}…` : id);
}

/**
 * A load error on one line, cause included. An invalid persona file names
 * the file on the first line and each failing field on the lines after
 * it, so the first line alone would say which file but not why:
 * "Invalid persona a.yaml: viewport.width: Expected number; locale: Required".
 */
function loadErrorOnOneLine(message: string, max = 400): string {
  const [head = "", ...rest] = stripAnsi(message)
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^-\s+/, ""))
    .filter((l) => l.length > 0);
  const text = rest.length > 0 ? `${head} ${rest.join("; ")}` : head;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Look up the persona a page tool (`see`, `act`, `extract`, `judge`,
 * `compare`, `diagnose`) was given, in the bundled persona folder.
 *
 * An unknown id is not an error: the call goes ahead without a persona, as
 * it always has, and `notice` says so and lists the ids that exist.
 */
export async function loadPersonaHints(id: string | undefined): Promise<PersonaHintsResult> {
  if (!id) return {};
  const dir = resolvePersonasDir();
  if (!fs.existsSync(dir)) {
    return {
      hints: { id },
      notice: `Persona ${quoteId(id)} was not found: the persona folder ${dir} does not exist, ${NO_PERSONA}`,
    };
  }
  let personas: Map<string, Persona>;
  try {
    personas = await loadPersonas(dir);
  } catch (err) {
    const reason = loadErrorOnOneLine(err instanceof Error ? err.message : String(err));
    return {
      hints: { id },
      notice: `Persona ${quoteId(id)} could not be loaded (${reason}), ${NO_PERSONA}`,
    };
  }
  const p = personas.get(id);
  if (!p) {
    return {
      hints: { id },
      notice: `Persona ${quoteId(id)} was not found, ${NO_PERSONA} ${knownIdsSentence(personas)}`,
    };
  }
  return {
    hints: {
      id: p.id,
      viewport: p.viewport,
      locale: p.locale,
      timezone: p.timezone,
      network_profile: (p as Record<string, unknown>).network_profile as string | undefined,
    },
  };
}

/** The persona id a page tool's arguments name, if any. */
export function personaArg(args: Record<string, unknown>): string | undefined {
  return typeof args.persona === "string" && args.persona.length > 0 ? args.persona : undefined;
}

/** A persona a call names, and the label its notice starts with, if any. */
export interface NamedPersona {
  label?: string;
  id: string | undefined;
}

/**
 * Wrap a page tool's handler so a reply to a call with an unknown persona
 * ends with a text block that says so. The handler's own result is not
 * changed. `personasOf` says where the call names its personas: by default
 * the top-level `persona` argument.
 */
export function withPersonaNotice(
  handler: (args: Record<string, unknown>) => Promise<ToolResult>,
  personasOf: (args: Record<string, unknown>) => NamedPersona[] = (args) => [{ id: personaArg(args) }],
): (args: Record<string, unknown>) => Promise<ToolResult> {
  return async (args) => {
    const result = await handler(args);
    const notices: string[] = [];
    for (const { label, id } of personasOf(args)) {
      const { notice } = await loadPersonaHints(id);
      if (notice) notices.push(label ? `${label}: ${notice}` : notice);
    }
    return withNotice(result, notices.length > 0 ? notices.join("\n") : null);
  };
}
