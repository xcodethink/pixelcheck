/**
 * Says in plain sentences what is wrong with a value that does not match a
 * JSON Schema: the arguments of a tool call, or an answer sent back to one.
 *
 * Each sentence names the place (`steps[0].type`), what it must be, and what
 * was given, so a model can correct it without reading the schema again.
 */

import Ajv, { type ErrorObject, type ValidateFunction } from "ajv";

export type Schema = Record<string, unknown>;

/** What is wrong with one place in the value. */
export interface SchemaProblem {
  /** The place, and the rule when one place can break several. */
  subject: string;
  text: string;
}

/** How the sentence for a field the schema does not declare is worded. */
export interface UnknownFieldWords {
  /** What the outermost object is: "a parameter of see". */
  topLevel: string;
  /** Said after "is not …": " and was ignored". */
  outcome: string;
}

const DEFAULT_WORDS: UnknownFieldWords = { topLevel: "a field that is read", outcome: "" };

let ajv: Ajv | undefined;

/** A checker for `schema`. Throws when Ajv cannot compile the schema. */
export function compileSchema(schema: Schema): ValidateFunction {
  ajv ??= new Ajv({ allErrors: true, strict: false, verbose: true, validateFormats: false });
  return ajv.compile(schema);
}

/** What `validate`, from {@link compileSchema}, finds wrong with `value`; empty when nothing is. */
export function problemsWith(
  validate: ValidateFunction,
  value: unknown,
  words: UnknownFieldWords = DEFAULT_WORDS,
): SchemaProblem[] {
  if (validate(value)) return [];
  return (validate.errors ?? []).map((err) => sentenceFor(err, words));
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function sentenceFor(err: ErrorObject, words: UnknownFieldWords): SchemaProblem {
  const at = pathOf(err.instancePath);
  switch (err.keyword) {
    case "additionalProperties": {
      const name = String((err.params as { additionalProperty: string }).additionalProperty);
      const subject = joinPath(at, name);
      const where = at ? `a field of \`${at}\`` : words.topLevel;
      const guess = closestName(name, Object.keys(propertiesOf(err.parentSchema)));
      return {
        subject,
        text: `\`${subject}\` is not ${where}${words.outcome}.${guess ? ` Did you mean \`${guess}\`?` : ""}`,
      };
    }
    case "required": {
      const name = String((err.params as { missingProperty: string }).missingProperty);
      const subject = joinPath(at, name);
      return { subject, text: `\`${subject}\` is required but was not given.` };
    }
    case "type": {
      const expected = String((err.params as { type: string | string[] }).type)
        .split(",")
        .map(typeName)
        .join(" or ");
      return { subject: at, text: `\`${at}\` must be ${expected}, not ${shown(err.data)}.` };
    }
    case "enum": {
      const allowed = ((err.params as { allowedValues: unknown[] }).allowedValues ?? [])
        .map((v) => JSON.stringify(v))
        .join(", ");
      return { subject: at, text: `\`${at}\` must be one of ${allowed}, not ${shown(err.data)}.` };
    }
    case "minimum":
    case "maximum": {
      const limit = (err.params as { limit: number }).limit;
      const bound = err.keyword === "minimum" ? "at least" : "at most";
      return { subject: at, text: `\`${at}\` must be ${bound} ${limit}, not ${String(err.data)}.` };
    }
    case "minLength":
      if ((err.params as { limit: number }).limit === 1) return { subject: at, text: `\`${at}\` must not be empty.` };
      return { subject: at, text: `\`${at}\` ${err.message ?? "is too short"}.` };
    default:
      return { subject: `${at}#${err.keyword}`, text: `\`${at || "arguments"}\` ${err.message ?? "is not valid"}.` };
  }
}

export function propertiesOf(schema: unknown): Record<string, unknown> {
  return isPlainObject(schema) && isPlainObject(schema.properties) ? schema.properties : {};
}

/** `/steps/0/type` → `steps[0].type`. */
function pathOf(instancePath: string): string {
  let out = "";
  for (const raw of instancePath.split("/").slice(1)) {
    const part = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    out = /^\d+$/.test(part) ? `${out}[${part}]` : joinPath(out, part);
  }
  return out;
}

export function joinPath(parent: string, name: string): string {
  return parent ? `${parent}.${name}` : name;
}

function typeName(t: string): string {
  switch (t) {
    case "boolean":
      return "a boolean (true or false)";
    case "array":
      return "a list";
    case "object":
      return "an object";
    case "integer":
      return "a whole number";
    case "null":
      return "null";
    default:
      return `a ${t}`;
  }
}

/** How a wrong value looks in a sentence: `the string "false"`, `a list`. */
function shown(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "a list";
  if (typeof value === "string") {
    const text = value.length > 40 ? `${value.slice(0, 40)}…` : value;
    return `the string ${JSON.stringify(text)}`;
  }
  if (typeof value === "object") return "an object";
  return `the ${typeof value} ${String(value)}`;
}

/**
 * The declared name `name` was most likely meant as: its snake_case form
 * (`fullPage` → `full_page`), the same letters in another case or with
 * other separators, or a name at most two edits away.
 */
export function closestName(name: string, candidates: string[]): string | undefined {
  const snake = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  const squash = (s: string) => s.toLowerCase().replace(/[-_]/g, "");
  const exact = candidates.find((c) => c === snake) ?? candidates.find((c) => squash(c) === squash(name));
  if (exact) return exact;
  if (name.length < 4) return undefined;
  let best: string | undefined;
  let bestDistance = 3;
  for (const c of candidates) {
    const d = editDistance(name.toLowerCase(), c.toLowerCase());
    if (d < bestDistance) {
      best = c;
      bestDistance = d;
    }
  }
  return best;
}

/** `candidates`, the ones `name` was most likely meant as first: `expect` → `expected`, `contains` → `text_contains`. */
export function nearestFirst(name: string, candidates: string[]): string[] {
  const guess = closestName(name, candidates);
  const wrong = name.toLowerCase();
  const holds = (long: string, short: string) => short.length > 2 && long.includes(short);
  const distance = (candidate: string): number => {
    const c = candidate.toLowerCase();
    if (candidate === guess) return 0;
    return holds(c, wrong) || holds(wrong, c) ? 1 : 1 + editDistance(wrong, c);
  };
  return [...candidates].sort((a, b) => distance(a) - distance(b));
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return row[b.length]!;
}
