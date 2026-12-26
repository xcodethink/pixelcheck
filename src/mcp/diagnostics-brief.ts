/**
 * The short form of `diagnostics` in the replies of `see` and `act`.
 *
 * Both tools record every request, cookie, storage key and timing of the
 * page. Sent whole, that was a third of an ordinary reply and most of the
 * reply for a page with many requests, and a caller rarely needs it. A reply
 * now says it in one line of counts (`summary`), names the first failed
 * requests (`failures`), keeps the pop-ups, and gives the path of a file
 * with everything (`file`), in the folder that holds the call's screenshot.
 *
 * `diagnostics: "full"` on the call, or `PIXELCHECK_DIAGNOSTICS=full` in the
 * server's environment, puts everything in the reply instead, and so does a
 * file that cannot be written. Only the MCP reply changes: the library's
 * result is as it was.
 *
 * What the page wrote (addresses it requested, names, pop-up text) is fenced
 * in the file as in the reply, since a model reads both (page-text.ts).
 * `summary` is built from numbers only, so it needs no fence.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import { clipText } from "../core/error-text.js";
import type { SeeResult } from "../core/primitives/see.js";
import { markPageText, newPageTextMarker } from "./page-text.js";
import { repliesAsV4 } from "./reply-shape.js";

type Diagnostics = NonNullable<SeeResult["diagnostics"]>;
type Popup = NonNullable<Diagnostics["popups"]>[number];

export type DiagnosticsMode = "summary" | "full";

/** Failed requests named in a reply. */
export const FAILURES_LISTED = 5;
/** Pop-ups described in a reply. */
export const POPUPS_LISTED = 5;
/** Characters kept of a failed request's address. */
const ADDRESS_MAX = 160;
/** Characters kept of a pop-up's text: as many as `dom.text_excerpt` has of the page's. */
const POPUP_TEXT_MAX = 500;

/** The name of the file, in the call's own folder. */
const FILE_NAME = "diagnostics.json";

/** A request that did not work: the status it was answered with, or why no answer came. */
export interface FailedRequestBrief {
  url: string;
  /** Left out for GET. */
  method?: string;
  status?: number;
  error?: string;
  /** A rule of the call made it fail. */
  mocked?: true;
}

export interface BriefDiagnostics {
  collected_at: Diagnostics["collected_at"];
  summary: string;
  failures?: FailedRequestBrief[];
  popups?: Popup[];
  visual?: Diagnostics["visual"];
  file: string;
}

/** The input-schema entry `see` and `act` share. */
export const DIAGNOSTICS_ARG = {
  type: "string",
  enum: ["summary", "full"],
  description:
    'Page diagnostics (network, cookies, storage, performance). "summary" (default): one line of counts, the first failed requests, and the path of a JSON file with everything. "full": everything in the reply.',
} as const;

/** The call's argument, else what the environment says (`PIXELCHECK_REPLY=v4` has everything, as 4.0 had), else the short form. */
export function diagnosticsMode(arg: unknown): DiagnosticsMode {
  if (arg === "summary" || arg === "full") return arg;
  const full = repliesAsV4() || (process.env.PIXELCHECK_DIAGNOSTICS ?? "").trim().toLowerCase() === "full";
  return full ? "full" : "summary";
}

function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** " (5 listed, the rest in file)" when a list below does not hold all `total`. */
function listedNote(listed: number, total: number): string {
  return listed < total ? ` (${listed} listed, the rest in file)` : "";
}

/** The failed requests, answered with an error status first, each one once. */
function failedRequests(network: NonNullable<Diagnostics["network"]>): FailedRequestBrief[] {
  const all: FailedRequestBrief[] = [
    ...network.requests
      .filter((r) => r.status !== null && r.status >= 400)
      .map((r) => ({ url: r.url, method: r.method, status: r.status as number, ...(r.mocked && { mocked: r.mocked }) })),
    ...network.failures.map((f) => ({ url: f.url, method: f.method, error: f.error_text, ...(f.mocked && { mocked: f.mocked }) })),
  ];
  const seen = new Set<string>();
  const out: FailedRequestBrief[] = [];
  for (const { url, method, ...why } of all) {
    const key = JSON.stringify([method, url, why]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ url: clipText(url, ADDRESS_MAX), ...(method === "GET" ? {} : { method }), ...why });
  }
  return out;
}

/** The short form of `full`, whose whole is in `file`. Page text is not fenced yet. */
export function briefDiagnostics(full: Diagnostics, file: string): BriefDiagnostics {
  const parts: string[] = [];
  let failures: FailedRequestBrief[] = [];
  const { network, cookies, storage, performance } = full;
  const popups = full.popups ?? [];

  if (network && network.request_count > 0) {
    failures = failedRequests(network).slice(0, FAILURES_LISTED);
    const recorded = network.request_count - (network.truncated_count ?? 0);
    const failed = network.failure_count + network.requests.filter((r) => r.status !== null && r.status >= 400).length;
    parts.push(
      `network ${count(network.request_count, "request")}` +
        (network.truncated_count ? ` (the first ${recorded} recorded)` : "") +
        (failed > 0 ? `, ${failed} failed${listedNote(failures.length, failed)}` : ""),
    );
  }
  if (cookies && cookies.length > 0) parts.push(`cookies ${cookies.length}`);
  const keys = storage ? storage.local_storage_keys + storage.session_storage_keys : 0;
  if (keys > 0) parts.push(`storage ${count(keys, "key")}`);
  const listedPopups = popups.slice(0, POPUPS_LISTED);
  if (popups.length > 0) parts.push(`popups ${popups.length}${listedNote(listedPopups.length, popups.length)}`);
  const timings = [
    ["load", performance?.load_ms],
    ["LCP", performance?.lcp_ms],
  ] as const;
  const shown = timings.flatMap(([name, ms]) => (ms ? [`${name} ${Math.round(ms)} ms`] : []));
  if (shown.length > 0) parts.push(shown.join(", "));

  return {
    collected_at: full.collected_at,
    summary: parts.join("; ") || "nothing recorded",
    ...(failures.length > 0 ? { failures } : {}),
    ...(listedPopups.length > 0
      ? { popups: listedPopups.map((p) => ({ ...p, body_text: clipText(p.body_text, POPUP_TEXT_MAX) })) }
      : {}),
    ...(full.visual ? { visual: full.visual } : {}),
    file,
  };
}

/** What a page tool returned, with its page text fenced and its diagnostics as the reply shows them. */
export interface PageReply<T> {
  result: T;
  /** Set when the file could not be written, so that everything is in the reply. */
  notice: string | null;
}

/**
 * `result` as the reply of `see` or `act` gives it. The file is written
 * here; when that fails (a full disk, a folder that cannot be written), the
 * reply holds everything and `notice` says why. Never throws.
 */
export function pageReply<T extends { artifacts_dir?: string; diagnostics?: Diagnostics }>(
  result: T,
  mode: DiagnosticsMode,
): PageReply<T> {
  // One marker for both, so a cookie's name reads the same in the file and the reply.
  const marker = newPageTextMarker();
  const whole = markPageText(result, marker);
  if (mode === "full" || !result.diagnostics || !result.artifacts_dir) return { result: whole, notice: null };

  const file = path.join(result.artifacts_dir, FILE_NAME);
  try {
    // A cached result names the folder of the call that made it, which may
    // have been pruned since.
    fs.mkdirSync(result.artifacts_dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${JSON.stringify(whole.diagnostics, null, 2)}\n`, { mode: 0o600 });
  } catch (err) {
    const why = (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err));
    return {
      result: whole,
      notice: `The page diagnostics could not be written to ${file} (${why}), so this reply has all of it.`,
    };
  }
  const brief = { ...result, diagnostics: briefDiagnostics(result.diagnostics, file) as Diagnostics };
  return { result: markPageText(brief, marker), notice: null };
}
