/**
 * Keeps the numbers a caller gives within a range.
 *
 * Playwright reads a timeout of 0 as "wait for ever", and a timer cannot
 * hold a delay of more than about 24 days, so a `timeout_ms` of 0 or of a
 * few billion left a call with no limit at all. A `wait` step could sleep
 * for as long as it was told, and a screen could be one pixel wide.
 *
 * The dispatcher runs every call's arguments through `boundArgs` before
 * anything else looks at them, so the tool, the call's time limit and the
 * argument check all see the same numbers. A number out of range becomes
 * the nearest accepted one, and the reply says so.
 */

/** The accepted values of a number, both ends included. */
export interface NumberRange {
  min: number;
  max: number;
}

/** A limit on waiting for the page: 100 ms to 10 minutes. */
export const TIMEOUT_MS: NumberRange = { min: 100, max: 600_000 };
/** How long a `wait` step sleeps: up to a minute. */
export const WAIT_MS: NumberRange = { min: 0, max: 60_000 };
/** How long `job_status` waits for a job to end: less than any client waits for a reply. */
export const JOB_WAIT_MS: NumberRange = { min: 0, max: 45_000 };
/** One side of the browser window, in CSS pixels. */
export const SCREEN_PX: NumberRange = { min: 200, max: 4_000 };

/** The arguments that have a range, by name, wherever a tool's schema has them without a range of its own. */
const RANGES = new Map<string, NumberRange>([
  ["timeout_ms", TIMEOUT_MS],
  ["ms", WAIT_MS],
  ["wait_ms", JOB_WAIT_MS],
  ["viewport_width", SCREEN_PX],
  ["viewport_height", SCREEN_PX],
]);

/** At most this many notes are listed; the rest are counted. */
const MAX_LISTED = 10;

/** `value`, or the end of `range` nearest to it; undefined for NaN, which is near neither. */
export function boundedNumber(value: number, range: NumberRange): number | undefined {
  if (Number.isNaN(value)) return undefined;
  return Math.min(range.max, Math.max(range.min, value));
}

export interface BoundedArgs {
  /** The arguments to run with: `args` itself when every number was in range. */
  args: Record<string, unknown>;
  /** One sentence for each number that was changed or left out. */
  notes: string[];
}

/** `args` with every number that has a range, at any depth of the tool's schema, within it. */
export function boundArgs(tool: { inputSchema: Record<string, unknown> }, args: Record<string, unknown>): BoundedArgs {
  const notes: string[] = [];
  return { args: bounded(tool.inputSchema, args, "", notes) as Record<string, unknown>, notes };
}

/** The reply block that lists `notes`. */
export function boundsNotice(toolName: string, notes: string[]): string | null {
  if (notes.length === 0) return null;
  const listed = notes.slice(0, MAX_LISTED).map((n) => `- ${n}`);
  if (notes.length > MAX_LISTED) listed.push(`- and ${notes.length - MAX_LISTED} more.`);
  return (
    `Argument check: ${toolName} accepts these numbers only within a range, so other values were used.\n` +
    listed.join("\n")
  );
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The range an argument's own schema gives, for a tool that accepts other values than the rest. */
function ownRange(schema: unknown): NumberRange | undefined {
  if (!isRecord(schema)) return undefined;
  const { minimum: min, maximum: max } = schema;
  return typeof min === "number" && typeof max === "number" ? { min, max } : undefined;
}

/** Follows the schema, so a field of another tool's result (`capture`) that has the same name is left alone. */
function bounded(schema: unknown, value: unknown, path: string, notes: string[]): unknown {
  if (!isRecord(schema)) return value;
  if (Array.isArray(value)) {
    const items = value.map((item, i) => bounded(schema.items, item, `${path}[${i}]`, notes));
    return items.some((item, i) => item !== value[i]) ? items : value;
  }
  if (!isRecord(value) || !isRecord(schema.properties)) return value;
  let out = value;
  for (const [key, sub] of Object.entries(schema.properties)) {
    const given = value[key];
    if (given === undefined) continue;
    const name = path ? `${path}.${key}` : key;
    const range = RANGES.has(key) ? (ownRange(sub) ?? RANGES.get(key)) : undefined;
    // One side of a viewport is not used at all, which the argument check says.
    const other = { viewport_width: "viewport_height", viewport_height: "viewport_width" }[key];
    if (other !== undefined && value[other] === undefined) continue;
    const used = range && typeof given === "number" ? boundedNumber(given, range) : bounded(sub, given, name, notes);
    if (Object.is(used, given)) continue;
    if (out === value) out = { ...value };
    if (used === undefined) {
      delete out[key];
      notes.push(`\`${name}\` is not a number, so it was left out.`);
      continue;
    }
    out[key] = used;
    if (range && typeof given === "number") {
      const [side, end] = given < range.min ? ["below", range.min] : ["above", range.max];
      notes.push(`\`${name}\` ${given} is ${side} ${end}, so ${used} was used.`);
    }
  }
  return out;
}
