/**
 * Argument coercion + persona resolution shared by MCP tool handlers.
 *
 * Kept as a side-effect-free module so per-tool files can import these
 * without dragging in `server.ts`.
 */

import * as fs from "node:fs";
import { defaultPersona, loadPersonas, resolvePersonasDir } from "../core/persona.js";
import type { SeePersonaHints } from "../core/primitives/see.js";
import type { Persona } from "../core/types.js";
import { stripAnsi, type TextContent, type ToolContent, type ToolResult } from "./result.js";
import { withNotice } from "./startup.js";
import { toolIsOn } from "./tool-groups.js";
import type { ToolCallContext } from "./registry.js";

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
 * Resolve a persona id to a Persona object, falling back to
 * {@link defaultPersona} when no id is given or the requested id doesn't
 * exist.
 */
export function resolvePersona(
  personas: Map<string, Persona>,
  id: string | undefined,
): Persona {
  if (id && personas.has(id)) return personas.get(id)!;
  return defaultPersona(personas);
}

/** "Known ids: a, b, c." with at most `max` ids, for a persona notice. */
function knownIdsSentence(personas: Map<string, Persona>, max = 20): string {
  const ids = [...personas.keys()].sort();
  if (ids.length === 0) return "No personas are available.";
  const shown = ids.slice(0, max).join(", ");
  const more = ids.length > max ? `, and ${ids.length - max} more` : "";
  return `Known ids: ${shown}${more}.${toolIsOn("list_personas") ? " list_personas describes them." : ""}`;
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
  /** Undefined when no persona was given, or the one given was not applied. */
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

/** The `network_profile` value that opens a page at full speed whatever the persona. */
export const FULL_SPEED = "none";

/** The `network_profile` parameter of the page tools. */
export const NETWORK_PROFILE_PARAM = {
  type: "string",
  enum: [FULL_SPEED],
  description: "none: ignore the persona's network speed.",
};

/** A persona's hints, or what was wrong with the id: `problem` has no full stop, `known` lists the ids there are. */
type PersonaLookup = { hints?: SeePersonaHints; problem?: undefined } | { hints?: undefined; problem: string; known?: string };

/**
 * Look up the persona a page tool (`see`, `act`, `extract`, `judge`,
 * `compare`, `diagnose`) was given, in the bundled persona folder.
 *
 * An unknown id is not an error: the call goes ahead without a persona, as
 * it always has, and `notice` says so and lists the ids that exist. No hints
 * are returned then, not even the id: the result names the persona it was
 * given, and would name one that was not applied.
 *
 * `networkProfile` is the call's own `network_profile` argument: "none"
 * leaves the persona's network speed out of the hints.
 */
export async function loadPersonaHints(
  id: string | undefined,
  networkProfile?: unknown,
): Promise<PersonaHintsResult> {
  const found = await lookUpPersona(id, networkProfile);
  if (found.problem === undefined) return found;
  return { notice: [`${found.problem}, ${NO_PERSONA}`, found.known].filter(Boolean).join(" ") };
}

/** The same for a call that cannot go on without the persona it names. */
export async function lookUpPersona(id: string | undefined, networkProfile?: unknown): Promise<PersonaLookup> {
  if (!id) return {};
  const dir = resolvePersonasDir();
  if (!fs.existsSync(dir)) {
    return { problem: `Persona ${quoteId(id)} was not found: the persona folder ${dir} does not exist` };
  }
  let personas: Map<string, Persona>;
  try {
    personas = await loadPersonas(dir);
  } catch (err) {
    const reason = loadErrorOnOneLine(err instanceof Error ? err.message : String(err));
    return { problem: `Persona ${quoteId(id)} could not be loaded (${reason})` };
  }
  const p = personas.get(id);
  if (!p) {
    return { problem: `Persona ${quoteId(id)} was not found`, known: knownIdsSentence(personas) };
  }
  return {
    hints: {
      id: p.id,
      viewport: p.viewport,
      locale: p.locale,
      timezone: p.timezone,
      network_profile: networkProfile === FULL_SPEED ? undefined : p.network_profile,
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
export function withPersonaNotice<C extends ToolContent = TextContent>(
  handler: (args: Record<string, unknown>, ctx?: ToolCallContext) => Promise<ToolResult<C>>,
  personasOf: (args: Record<string, unknown>) => NamedPersona[] = (args) => [{ id: personaArg(args) }],
): (args: Record<string, unknown>, ctx?: ToolCallContext) => Promise<ToolResult<C | TextContent>> {
  return async (args, ctx) => {
    const result = await handler(args, ctx);
    const notices: string[] = [];
    for (const { label, id } of personasOf(args)) {
      const { notice } = await loadPersonaHints(id);
      if (notice) notices.push(label ? `${label}: ${notice}` : notice);
    }
    return withNotice(result, notices.length > 0 ? notices.join("\n") : null);
  };
}
