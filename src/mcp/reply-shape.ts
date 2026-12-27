/**
 * What an MCP reply says of a tool's result.
 *
 * The library returns a result whole, and so do the files it writes. The AI
 * that called a tool pays for every character of the reply, so the reply
 * leaves out what is of no use to it: the version of the result's format,
 * the folder of the call (each file it may need is named by its path), the
 * times of day, the size and checksum of a picture. It also leaves out what
 * it would say twice: an address that is the page's own, the name of the
 * persona when none was used, headings that the page summary lists, a schema
 * the call itself gave, a judge's scores in their second form, and what a
 * comparison and its two sides have in common.
 *
 * Errors, warnings, notices, the fences around page text and the paths of
 * files are never left out. docs/contracts/RESULT_SCHEMA.md lists every field.
 *
 * The page chose the address it ended at. A token or a one-time code in it
 * that the call did not give (a sign-in that goes on to
 * `/callback?code=...`) is the user's, and is masked as it is in every other
 * address of a reply.
 *
 * `PIXELCHECK_REPLY=v4` in the server's environment turns this off: replies
 * then have every field they had in 4.0, with all page diagnostics
 * (diagnostics-brief.ts). It is there for scripts that read those fields.
 */
import { clipText } from "../core/error-text.js";
import { redactUrl } from "../core/url-redaction.js";

type Json = Record<string, unknown>;

const V4 = "v4";

const setting = (): string => (process.env.PIXELCHECK_REPLY ?? "").trim();

/** Whether replies have the fields they had in 4.0. */
export function repliesAsV4(): boolean {
  return setting().toLowerCase() === V4;
}

/** What is wrong with `PIXELCHECK_REPLY`, for the person who set it; null when nothing is. */
export function replySettingProblem(): string | null {
  const value = setting();
  if (value === "" || repliesAsV4()) return null;
  return `PIXELCHECK_REPLY is ${JSON.stringify(clipText(value, 40))}, which it does not know, so replies have their usual fields. Its one value is ${V4}: the fields of 4.0.`;
}

/** The results that describe a page, and so name the folder of the call. In any other, a field of the same name says something else. */
const PAGE_RESULTS: ReadonlySet<string> = new Set([
  "SeeResult",
  "ActResult",
  "ExtractResult",
  "JudgeResult",
  "CompareResult",
  "DiagnoseResult",
  "JudgementRequest",
]);

/** Fields of a page result that tell the AI nothing. */
const OF_NO_USE = ["artifacts_dir", "loaded_at", "started_at", "finished_at"];

/** What a tool calls the persona of a call that named none. */
const NO_PERSONA = /^(?:see|act|extract|judge|diagnose)-default-desktop$/;

/** `result`, and in it the sides of a comparison and their reviews, without the credentials the page put in its address. */
function withAddressMasked(result: Json): Json {
  const out = { ...result };
  if (typeof out.url_final === "string") {
    out.url_final = redactUrl(out.url_final, typeof out.url_input === "string" ? out.url_input : undefined);
  }
  for (const part of ["side_a", "side_b", "judge"]) {
    if (isObject(out[part])) out[part] = withAddressMasked(out[part]);
  }
  return out;
}

/** What an `extract` call gave, or was made from its schema. */
const CALLERS_WORDS = ["schema_used", "instruction_used", "selector_used"];

/** What the review of one side of a comparison can share with the side, or with the comparison. */
const SHARED = ["url_input", "url_final", "title", "screenshot", "page_problem", "may_still_be_loading", "rubrics", "criteria", "model"];

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function without(o: Json, keys: readonly string[]): Json {
  return Object.fromEntries(Object.entries(o).filter(([key]) => !keys.includes(key)));
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Whether the address the call gave is the page's, but for how it is written and for what is redacted in the page's. */
function sameAddress(given: unknown, final: unknown): boolean {
  if (typeof given !== "string" || typeof final !== "string") return false;
  return given === final || (URL.canParse(given) && redactUrl(new URL(given).href) === final);
}

const FENCED = /^<<<UNTRUSTED:[^>]*>>>([\s\S]*)<<<END:[^>]*>>>$/;

/** `dom` without its headings when the summary, where they come from, has them all. */
function domOnce(dom: Json): Json {
  const { headings, summary } = dom;
  if (!Array.isArray(headings) || typeof summary !== "string") return dom;
  const lines = new Set((FENCED.exec(summary)?.[1] ?? summary).split("\n"));
  const listed = headings.every((h) => typeof h === "string" && lines.has(FENCED.exec(h)?.[1] ?? h));
  return listed ? without(dom, ["headings"]) : dom;
}

const fileOnly = (picture: unknown): unknown => (isObject(picture) && typeof picture.path === "string" ? { path: picture.path } : picture);

/** A result that describes a page, or one side of a comparison. */
function page(result: Json): Json {
  const out = without(result, OF_NO_USE);
  // A capture that a call hands over need not say which address was asked for: then it is "".
  if (out.url_input === "" || sameAddress(out.url_input, out.url_final)) delete out.url_input;
  if (typeof out.persona_id === "string" && NO_PERSONA.test(out.persona_id)) delete out.persona_id;
  if ("screenshot" in out) out.screenshot = fileOnly(out.screenshot);
  if (isObject(out.layout) && "viewport_screenshot" in out.layout) {
    out.layout = { ...out.layout, viewport_screenshot: fileOnly(out.layout.viewport_screenshot) };
  }
  if (isObject(out.dom)) out.dom = domOnce(out.dom);
  if (Array.isArray(out.steps)) out.steps = out.steps.map((step) => (isObject(step) ? actStep(step, out.cost_usd === 0) : step));
  return out;
}

/** A step of `act`. When the call cost nothing, no step did. */
function actStep(step: Json, free: boolean): Json {
  const out = free ? without(step, ["cost_usd"]) : { ...step };
  if ("screenshot" in out) out.screenshot = fileOnly(out.screenshot);
  return out;
}

/** A review of a page. Its `diagnostics.visual` is a copy of its own scores and findings, in the form other results have. */
function review(result: Json): Json {
  const out = page(result);
  if (isObject(out.diagnostics)) {
    const rest = without(out.diagnostics, ["visual"]);
    if (Object.keys(rest).every((key) => key === "collected_at")) delete out.diagnostics;
    else out.diagnostics = rest;
  }
  return out;
}

function comparison(result: Json): Json {
  const out = page(result);
  for (const name of ["side_a", "side_b"]) {
    const side = out[name];
    if (!isObject(side)) continue;
    const { judge } = side;
    if (!isObject(judge)) {
      out[name] = page(side);
      continue;
    }
    const said = SHARED.filter((key) => key in judge && same(judge[key], key in side ? side[key] : result[key]));
    out[name] = page({ ...side, judge: review(without(judge, ["schema_version", ...said])) });
  }
  return out;
}

const SHAPES: Record<string, (result: Json) => Json> = {
  JudgeResult: review,
  CompareResult: comparison,
  ExtractResult: (result) => page(without(result, CALLERS_WORDS)),
  // The index names each finding again under its dimension.
  DiagnoseResult: (result) => page(without(result, ["findings_by_dimension"])),
};

/** 4.0 said in every row of `env` whether the variable is required, and what it is by default: "" for nothing. */
function withEveryRowWhole(capabilities: Json): Json {
  const env = capabilities.env as Json[];
  return { ...capabilities, env: env.map((row) => ({ default: "", required: false, ...row })) };
}

/** `result`, whose schema is `resultName`, as an MCP reply gives it. `result` itself is not changed. */
export function shapeReply<T>(resultName: string, result: T): T {
  if (!isObject(result)) return result;
  const ofPage = PAGE_RESULTS.has(resultName);
  const masked = ofPage ? withAddressMasked(result) : result;
  if (repliesAsV4()) return (resultName === "ListCapabilitiesResult" ? withEveryRowWhole(masked) : masked) as T;
  const rest = without(masked, ["schema_version"]);
  return (ofPage ? (SHAPES[resultName] ?? page)(rest) : rest) as T;
}
