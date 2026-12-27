/**
 * Records each `see` or `act` call in an audit's session as a step. The
 * evidence of any session (core/evidence) is made of the same steps.
 *
 * What is kept is what the browser gave, not what the AI says about it: the
 * address, the errors, and a copy of the screenshot. What was typed into a
 * field is left out, since it can be a password.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import type { PageProblem } from "../block-page.js";
import { clipText } from "../error-text.js";
import { inWords } from "../refs/target.js";
import type { ConsoleError } from "../types.js";
import { redactUrl } from "../url-redaction.js";
import { auditDir, readAudit, saveAudit, type AuditStep, type CallerAudit } from "./store.js";

/** Console errors kept of one step. */
const ERRORS_KEPT = 20;
const TEXT_MAX = 200;

/** The parts of a `see` or `act` result a step is made of. */
export interface RecordedResult {
  status: "ok" | "error";
  error?: string;
  url_final: string;
  title: string;
  duration_ms: number;
  console: { errors: ConsoleError[] } | null;
  screenshot: { path: string; sha256: string } | null;
  page_problem?: PageProblem;
  layout?: { viewport_width: number; scroll_width: number; horizontal_overflow: boolean };
  diagnostics?: {
    network?: { requests: ReadonlyArray<{ status: number | null }>; failure_count: number };
  };
}

/** The arguments of a call that say what it did. */
export interface RecordedCall {
  tool: "see" | "act";
  url?: unknown;
  steps?: unknown;
  /** The elements a step named by number or by role and name, as the page calls them. */
  worksOn?: ReadonlyMap<number, readonly string[]>;
  zoom?: unknown;
  mocks?: unknown;
  offline?: unknown;
  /** The size the call gave the window. */
  viewport?: { width: number; height: number };
}

const text = (value: unknown): string => (typeof value === "string" ? clipText(value, TEXT_MAX) : "");

/** An element as a step names it. One that has only a number is called by what the page calls it, with the number after that. */
function element(given: unknown, asFound: string | undefined): string {
  if (given === null || typeof given !== "object") return text(given);
  const { selector, ref, find } = given as Record<string, unknown>;
  if (typeof ref === "string") return [text(asFound), `[${text(ref)}]`].filter(Boolean).join(" ");
  const { role, name } = (find ?? {}) as Record<string, unknown>;
  return typeof role === "string" ? inWords({ role: text(role), ...(typeof name === "string" ? { name } : {}) }) : text(selector);
}

/** One action of `act`, without what it typed. `found` has the elements it worked on, as the page calls them. */
export function described(step: unknown, found: readonly string[] = []): string {
  if (step === null || typeof step !== "object") return "";
  const s = step as Record<string, unknown>;
  const on = element(s, found[0]);
  switch (s.type) {
    case "goto":
      return `goto ${typeof s.url === "string" ? clipText(redactUrl(s.url), TEXT_MAX) : ""}`;
    case "press":
      return `press ${text(s.key)}${on ? ` in ${on}` : ""}`;
    case "drag":
      return `drag ${element(s.from, found[0])} to ${element(s.to, found[1])}`;
    case "tab":
      return `tab ${text(s.do)}${typeof s.index === "number" ? ` ${s.index}` : ""}`;
    case "wait":
      return `wait ${typeof s.ms === "number" ? s.ms : ""} ms`;
    case "offline":
      return s.offline === false ? "back online" : "offline";
    default:
      return [text(s.type), on].filter(Boolean).join(" ");
  }
}

/** What {@link described} says, for a reply: without what a page calls its elements. */
export function inOwnWords(did: string): string {
  return did.replace(/ \S+(?: "(?:[^"\\]|\\.)*")? (?=\[(?:f\d+)?e\d+\])/g, " ");
}

function whatWasDone(call: RecordedCall, layout: RecordedResult["layout"]): string[] {
  const opened = typeof call.url === "string" ? [`open ${clipText(redactUrl(call.url), TEXT_MAX)}`] : [];
  const actions = Array.isArray(call.steps) ? call.steps.map((step, i) => described(step, call.worksOn?.get(i))).filter(Boolean) : [];
  return [
    ...opened,
    ...actions,
    ...(call.zoom !== undefined && call.zoom !== null ? ["close-up"] : []),
    ...(Array.isArray(call.mocks) && call.mocks.length > 0 ? ["with answers replaced by mocks"] : []),
    ...(call.offline === true ? ["offline"] : []),
    ...(call.viewport ? [`window of ${call.viewport.width}x${call.viewport.height}`] : []),
    // The picture shows the whole width, and with it what a visitor does not see.
    ...(layout?.horizontal_overflow ? [`page ${layout.scroll_width} px wide in a window of ${layout.viewport_width} px`] : []),
  ];
}

function failedRequests(result: RecordedResult): number {
  const network = result.diagnostics?.network;
  if (!network) return 0;
  return network.failure_count + network.requests.filter((r) => r.status !== null && r.status >= 400).length;
}

/** A finished call as a step: all but its number and its picture, which whoever keeps the step gives it. */
export function stepOf(call: RecordedCall, result: RecordedResult, now: Date): Omit<AuditStep, "id" | "screenshot" | "screenshot_sha256"> {
  const errors = result.console?.errors ?? [];
  return {
    tool: call.tool,
    did: whatWasDone(call, result.layout),
    status: result.status,
    ...(result.error !== undefined ? { error: result.error } : {}),
    url: redactUrl(result.url_final),
    title: result.title,
    at: now.toISOString(),
    duration_ms: result.duration_ms,
    console_errors: errors.slice(0, ERRORS_KEPT),
    page_errors: errors.filter((e) => e.type === "pageerror").length,
    failed_requests: failedRequests(result),
    ...(result.page_problem ? { page_problem: result.page_problem.kind } : {}),
  };
}

/** What the session had to say that belongs in the report. */
export interface WalkState {
  /** The sites its browser was opened with. */
  sites?: string[];
  /** Why the browser is not the one the step before had. */
  interruption?: string;
}

/**
 * Add a finished call to `audit`, with a copy of its screenshot. Undefined,
 * and nothing is added, when the verdict was taken while the call ran.
 */
export async function recordStep(
  audit: CallerAudit,
  call: RecordedCall,
  result: RecordedResult,
  walk: WalkState = {},
  now = new Date(),
): Promise<AuditStep | undefined> {
  const id = `s${audit.steps.length + 1}`;
  let screenshot: Pick<AuditStep, "screenshot" | "screenshot_sha256"> = {};
  if (result.screenshot) {
    const file = `${id}${path.extname(result.screenshot.path) || ".png"}`;
    await fs.promises.copyFile(result.screenshot.path, path.join(auditDir(audit.id), file), fs.constants.COPYFILE_FICLONE);
    screenshot = { screenshot: file, screenshot_sha256: result.screenshot.sha256 };
  }
  const step: AuditStep = { id, ...stepOf(call, result, now), ...screenshot };
  // Read again: the verdict may have come while this call ran.
  const current = readAudit(audit.id);
  if (current.reported) return undefined;
  saveAudit({
    ...current,
    ...(walk.sites ? { sites: walk.sites } : {}),
    last_used_at: now.toISOString(),
    steps: [...current.steps, step],
    interruptions: walk.interruption === undefined ? current.interruptions : [...current.interruptions, `Before ${id}: ${walk.interruption}`],
  });
  return step;
}
