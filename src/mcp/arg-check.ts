/**
 * Checks a tool call's arguments against the tool's own input schema.
 *
 * The tools read their arguments by hand and quietly drop what they cannot
 * use: `fullPage` for `full_page`, the string "false" for a boolean, one
 * side of a viewport, a misspelt wait state. The call still succeeds, and
 * the model believes the argument took effect. `argProblems` lists those
 * problems so the dispatcher can say so in the reply. It never changes the
 * arguments: a tool runs exactly as it did before, it is only no longer
 * silent. (Numbers out of range are put in range before: `bounded-args.ts`.) A tool that sets `strictArgs` is refused instead when its
 * arguments break the schema (`argRefusal`); the two rules about how the
 * original tools read a viewport and `wait_for` do not apply to it.
 *
 * The schema is checked with Ajv against a copy in which every object
 * rejects fields it does not declare. The copy is never sent to clients,
 * so `tools/list` is unchanged.
 */

import Ajv, { type ErrorObject, type ValidateFunction } from "ajv";

type Schema = Record<string, unknown>;

/**
 * Fields that take another tool's whole result (`capture` is a `see` or
 * `extract` reply), so their extra fields are expected, not mistakes.
 */
const OPEN_FIELDS = new Set(["capture"]);

/** At most this many problems are listed; the rest are counted. */
const MAX_LISTED = 10;

const WAIT_LITERALS = ["load", "domcontentloaded", "networkidle"];

/**
 * Element names a bare-word `wait_for` may legitimately select: HTML
 * (current and obsolete names browsers still parse), SVG and MathML, in
 * lower case. A bare word that is none of these (and has no hyphen, so is no
 * custom element) matches nothing on an ordinary page. MathML's `<none>` is
 * left out on purpose: it only appears inside `<mmultiscripts>`, and "none"
 * is how a caller says "no wait", which is worth reporting.
 */
const ELEMENT_NAMES = new Set(
  [
    // HTML
    "a abbr address area article aside audio b base bdi bdo blockquote body br button canvas " +
      "caption cite code col colgroup data datalist dd del details dfn dialog div dl dt em embed " +
      "fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html i " +
      "iframe img input ins kbd label legend li link main map mark menu meta meter nav noscript " +
      "object ol optgroup option output p param picture pre progress q rb rp rt rtc ruby s samp " +
      "script search section select selectedcontent slot small source span strong style sub " +
      "summary sup table tbody td template textarea tfoot th thead time title tr track u ul var " +
      "video wbr",
    // Obsolete HTML that browsers still parse into elements
    "acronym applet basefont bgsound big blink center dir fencedframe font frame frameset " +
      "isindex keygen listing marquee menuitem multicol nextid nobr noembed noframes plaintext " +
      "portal spacer strike tt xmp",
    // SVG, including SVG 1.1 names some pages still carry
    "svg animate animatemotion animatetransform circle clippath defs desc discard ellipse " +
      "feblend fecolormatrix fecomponenttransfer fecomposite feconvolvematrix fediffuselighting " +
      "fedisplacementmap fedistantlight fedropshadow feflood fefunca fefuncb fefuncg fefuncr " +
      "fegaussianblur feimage femerge femergenode femorphology feoffset fepointlight " +
      "fespecularlighting fespotlight fetile feturbulence filter foreignobject g image line " +
      "lineargradient marker mask metadata mpath path pattern polygon polyline radialgradient " +
      "rect set stop switch symbol text textpath tspan use view altglyph altglyphdef " +
      "altglyphitem animatecolor cursor glyph glyphref hkern tref vkern",
    // MathML
    "math maction annotation menclose merror mfenced mfrac mi mmultiscripts mn mo mover " +
      "mpadded mphantom mprescripts mroot mrow ms mspace msqrt mstyle msub msubsup msup mtable " +
      "mtd mtext mtr munder munderover semantics",
  ]
    .join(" ")
    .split(" "),
);

let ajv: Ajv | undefined;
const validators = new WeakMap<object, ValidateFunction | null>();

function validatorFor(schema: Schema): ValidateFunction | null {
  const known = validators.get(schema);
  if (known !== undefined) return known;
  let fn: ValidateFunction | null;
  try {
    ajv ??= new Ajv({ allErrors: true, strict: false, verbose: true, validateFormats: false });
    fn = ajv.compile(closed(schema));
  } catch {
    // A schema Ajv cannot compile is not checked; it never fails a call.
    fn = null;
  }
  validators.set(schema, fn);
  return fn;
}

/** A copy of `schema` in which objects reject the fields they do not declare. */
function closed(schema: Schema): Schema {
  const out: Schema = { ...schema };
  const props = schema.properties;
  if (isPlainObject(props)) {
    const next: Record<string, unknown> = {};
    for (const [key, sub] of Object.entries(props)) {
      next[key] = OPEN_FIELDS.has(key) || !isPlainObject(sub) ? sub : closed(sub);
    }
    out.properties = next;
    if (schema.additionalProperties === undefined) out.additionalProperties = false;
  }
  if (isPlainObject(schema.items)) out.items = closed(schema.items);
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

interface CheckedTool {
  name: string;
  inputSchema: Record<string, unknown>;
}

/**
 * What a call to one of the original tools did with arguments that do not
 * match its input schema, one sentence each: schema errors first, in the
 * order of the schema, then the viewport and `wait_for` rules. Empty when
 * the arguments are fine, and also when the check itself cannot run: it
 * never throws.
 */
export function argProblems(tool: CheckedTool, args: Record<string, unknown>): string[] {
  try {
    const problems = new Problems();
    schemaProblems(tool, args, problems, true);
    walk(tool.inputSchema, args, "", problems);
    return problems.list;
  } catch {
    return [];
  }
}

/** The reply block that lists `problems` for a call that ran. */
export function argNotice(toolName: string, problems: string[]): string | null {
  if (problems.length === 0) return null;
  return (
    `Argument check: ${toolName} ran with these arguments as given, but they do not match its input schema.\n` +
    listed(problems)
  );
}

/**
 * The error text that refuses a `strictArgs` tool whose arguments break
 * its input schema, or null when they do not and the tool may run.
 */
export function argRefusal(tool: CheckedTool, args: Record<string, unknown>): string | null {
  let problems: string[];
  try {
    const found = new Problems();
    schemaProblems(tool, args, found, false);
    problems = found.list;
  } catch {
    return null;
  }
  if (problems.length === 0) return null;
  return (
    `${tool.name} was not run: its arguments do not match its input schema. Fix them and call again.\n` +
    listed(problems)
  );
}

/** Problem sentences, at most one per argument and rule. */
class Problems {
  readonly list: string[] = [];
  private readonly seen = new Set<string>();

  add(subject: string, text: string): void {
    if (this.seen.has(subject)) return;
    this.seen.add(subject);
    this.list.push(text);
  }
}

/**
 * Adds the schema errors. `ran` says whether the tool ran, so whether an
 * unknown argument "was ignored" or the call was refused.
 */
function schemaProblems(tool: CheckedTool, args: Record<string, unknown>, out: Problems, ran: boolean): void {
  const validate = validatorFor(tool.inputSchema);
  if (!validate || validate(args)) return;
  for (const err of validate.errors ?? []) {
    const line = describeError(err, tool.name, ran);
    out.add(line.subject, line.text);
  }
}

function listed(problems: string[]): string {
  const shown = problems.slice(0, MAX_LISTED).map((p) => `- ${p}`);
  const rest = problems.length - shown.length;
  if (rest > 0) shown.push(`- and ${rest} more.`);
  return shown.join("\n");
}

// ── Schema errors ──────────────────────────────────────────────────────

function describeError(err: ErrorObject, toolName: string, ran: boolean): { subject: string; text: string } {
  const at = pathOf(err.instancePath);
  switch (err.keyword) {
    case "additionalProperties": {
      const name = String((err.params as { additionalProperty: string }).additionalProperty);
      const subject = joinPath(at, name);
      const where = at ? `a field of \`${at}\`` : `a parameter of ${toolName}`;
      const guess = closestName(name, Object.keys(propertiesOf(err.parentSchema)));
      return {
        subject,
        text: `\`${subject}\` is not ${where}${ran ? " and was ignored" : ""}.${guess ? ` Did you mean \`${guess}\`?` : ""}`,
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
    default:
      return { subject: `${at}#${err.keyword}`, text: `\`${at || "arguments"}\` ${err.message ?? "is not valid"}.` };
  }
}

function propertiesOf(schema: unknown): Record<string, unknown> {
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

function joinPath(parent: string, name: string): string {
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

// ── Rules the schema cannot state ──────────────────────────────────────

/**
 * Walks the arguments alongside the schema and applies, at every object
 * level, the rules a JSON schema cannot express: a viewport needs both
 * sides, a `wait_for` that is no load state is used as a CSS selector, and
 * a step field is read only by the step types its description names.
 */
function walk(
  schema: unknown,
  value: unknown,
  path: string,
  out: Problems,
): void {
  if (!isPlainObject(schema)) return;
  if (Array.isArray(value) && isPlainObject(schema.items)) {
    value.forEach((item, i) => walk(schema.items, item, `${path}[${i}]`, out));
    return;
  }
  const props = propertiesOf(schema);
  if (!isPlainObject(value) || Object.keys(props).length === 0) return;
  if ("viewport_width" in props && "viewport_height" in props) checkViewport(value, path, out);
  // Of act's steps only `goto` reads `wait_for`. An object whose schema has
  // no `type` (a tool's top-level arguments) always reads it, even beside a
  // stray `type` the caller added.
  if ("wait_for" in props && (!("type" in props) || value.type === undefined || value.type === "goto")) {
    checkWaitFor(value.wait_for, joinPath(path, "wait_for"), out);
  }
  checkStepFields(props, value, path, out);
  for (const [key, sub] of Object.entries(props)) {
    if (key in value && !OPEN_FIELDS.has(key)) walk(sub, value[key], joinPath(path, key), out);
  }
}

/**
 * The step types a field's description names as reading it: `[goto]`,
 * `[click/fill/wait_for/scroll]`, every such tag in the text. Null when the
 * description names none.
 */
export function stepTypesOf(schema: unknown): Set<string> | null {
  if (!isPlainObject(schema) || typeof schema.description !== "string") return null;
  const types = new Set<string>();
  for (const m of schema.description.matchAll(/\[([a-z_]+(?:\/[a-z_]+)*)\]/g)) {
    for (const t of m[1]!.split("/")) types.add(t);
  }
  return types.size > 0 ? types : null;
}

/**
 * In an object whose `type` picks one of several kinds (an `act` step), a
 * field whose description names the kinds that read it is dropped by any
 * other kind: `timeout_ms` on a `press` step, `wait_for` on a `click`. The
 * tool runs without it; this says so.
 */
function checkStepFields(
  props: Record<string, unknown>,
  value: Record<string, unknown>,
  path: string,
  out: Problems,
): void {
  const kinds = isPlainObject(props.type) ? props.type.enum : undefined;
  const kind = value.type;
  if (!Array.isArray(kinds) || typeof kind !== "string" || !kinds.includes(kind)) return;
  for (const key of Object.keys(value)) {
    if (key === "type" || !(key in props)) continue;
    const readers = stepTypesOf(props[key]);
    if (readers && !readers.has(kind)) {
      const name = joinPath(path, key);
      out.add(`${name}#step`, `\`${name}\` is not used by a \`${kind}\` step and was ignored.`);
    }
  }
}

/**
 * Every tool applies a viewport only when both sides are non-zero numbers
 * (`if (w && h)`). In a call through the server a size of 0 or less never
 * gets here: `boundArgs` has replaced it, and says so itself.
 */
function checkViewport(obj: Record<string, unknown>, path: string, out: Problems): void {
  const wName = joinPath(path, "viewport_width");
  const hName = joinPath(path, "viewport_height");
  const w = obj.viewport_width;
  const h = obj.viewport_height;
  const wNum = typeof w === "number";
  const hNum = typeof h === "number";
  if (wNum && h === undefined) {
    out.add(`${wName}#viewport`, `\`${wName}\` was given without \`${hName}\`, so no viewport was applied. Give both.`);
    return;
  }
  if (hNum && w === undefined) {
    out.add(`${hName}#viewport`, `\`${hName}\` was given without \`${wName}\`, so no viewport was applied. Give both.`);
    return;
  }
  if (!wNum || !hNum) return;
  for (const [name, size] of [
    [wName, w],
    [hName, h],
  ] as const) {
    if (size === 0) {
      out.add(`${name}#viewport`, `\`${name}\` is 0, so no viewport was applied. Sizes must be positive.`);
    } else if (!(size > 0)) {
      out.add(`${name}#viewport`, `\`${name}\` must be a positive number, not ${size}.`);
    }
  }
}

/**
 * Every tool treats a `wait_for` other than the three load states as a CSS
 * selector, and an empty one as not given.
 */
function checkWaitFor(value: unknown, name: string, out: Problems): void {
  if (typeof value !== "string" || WAIT_LITERALS.includes(value)) return;
  if (value.length === 0) {
    out.add(`${name}#wait`, `\`${name}\` is empty and was ignored.`);
    return;
  }
  // Selector syntax (`#app`, `.ready`, `[data-x]`, `a b`) or a real element
  // name: a genuine selector.
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(value) || ELEMENT_NAMES.has(value.toLowerCase())) return;
  const states = WAIT_LITERALS.join(", ");
  const guess = closestName(value, WAIT_LITERALS);
  if (guess) {
    out.add(
      `${name}#wait`,
      `\`${name}\` ${JSON.stringify(value)} is not one of ${states}, so it was used as a CSS selector. Did you mean ${JSON.stringify(guess)}?`,
    );
  } else if (/^[A-Za-z][A-Za-z0-9]*$/.test(value)) {
    // A bare word with no hyphen is no custom element either.
    out.add(
      `${name}#wait`,
      `\`${name}\` ${JSON.stringify(value)} is not one of ${states}, so it was used as a CSS selector for <${value}> elements, which ordinary pages do not have.`,
    );
  }
}

// ── Name suggestions ───────────────────────────────────────────────────

/**
 * The declared name `name` was most likely meant as: its snake_case form
 * (`fullPage` → `full_page`), the same letters in another case or with
 * other separators, or a name at most two edits away.
 */
function closestName(name: string, candidates: string[]): string | undefined {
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
