/**
 * `see` primitive — one-shot navigation snapshot for AI clients.
 *
 * Intent: an AI agent (Claude Code etc.) wants to "look at" a URL and get
 * back a structured observation — DOM summary, console errors, a saved
 * screenshot, and (optionally) a short natural-language note answering a
 * question about the page. This is the lightest primitive in the kit:
 *   - No scenario YAML
 *   - No persona file required (persona hints are optional)
 *   - No reporter / SPA / history pipeline
 *   - 0 LLM cost when `goal` is omitted (snapshot only; result is cacheable)
 *   - When `goal` is provided: the goal vision call, plus a lightweight
 *     visual-state / key-elements vision call (gated on `goal`, see below)
 *
 * Architectural note: this primitive deliberately bypasses Stagehand and the
 * runner. It uses raw Playwright. Stagehand's init cost (~3-5 s + LLM-bound
 * model initialisation) defeats the point of `see`. The trade-off is that
 * `see` does not run the full stealth-core fingerprint patches; if a target
 * site requires bot-evasion the caller should reach for `audit_url` /
 * `explore_url` instead.
 *
 * Cost-guard: vision calls go through `callVision`, which already wires the
 * cost ledger and the per-run AsyncLocalStorage scope. So an
 * MCP `see` invocation under the standard dispatcher already inherits its
 * own per-run snapshot.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { BrowserContext, Page } from "playwright";

import { pixelcheckHome } from "../home-dir.js";
import { getLogger } from "../logger.js";
import { DEFAULT_MODELS } from "../models.js";
import { launchAndOpenPage } from "../browser/open-page.js";
import { findPageProblem, type PageProblem } from "../block-page.js";
import { throwIfCallCancelled } from "../call-scope.js";
import { Downloads, type DownloadReport } from "../downloads.js";
import { describeError } from "../error-text.js";
import { isGuardStop, throwIfGuardRefused } from "../net-guard/navigation.js";
import { domResult, readDomSummary, type DomResult } from "../../agent/dom-summary.js";
import {
  captureLayout,
  changeSinceCapture,
  readWhole,
  saveCapture,
  startCapture,
  type CaptureChange,
  type PageLayout,
} from "../page-capture.js";
import type { InlineImageInfo } from "../image.js";
import { scrollForLazyContent } from "../lazy-scroll.js";
import { withinReadLimit } from "../page-read-limit.js";
import { DEFAULT_WAIT_CACHE_KEY, settleReplaced } from "../page-settle.js";
import { callVision, isMissingApiKeyError, type VisionResponse } from "../llm.js";
import { checkMocks, takeSimulation, type CheckedMocks, type MockRule, type SimulationReport } from "../mocks.js";
import { KEY_ELEMENTS_MAX, KeyElementSchema, VisualStateSchema } from "../result-schema.js";
import {
  compressForVision,
  compressForVisionMulti,
  MULTI_IMAGE_PROMPT_NOTE,
} from "../image.js";
import { browserField, type BrowserName, type OtherBrowser } from "../browser/browser-name.js";
import type { ConsoleError } from "../types.js";
import { RESULT_SCHEMA_VERSION, type ResultCacheMeta } from "../result-schema.js";
import { cacheEnabledFor, withResultCache } from "../result-cache.js";
import { VisualCollector, shouldScore } from "../visual-collector.js";
import { consoleErrorCount } from "../console-errors.js";
import { screenshotMasked } from "../masked-screenshot.js";
import { captureZoom, needsWholePage, type ZoomInfo, type ZoomOptions } from "../zoom.js";
import { refLines, REFS_FIRST, REFS_LAST, refsFile, takeRefs, type PageRefs } from "../refs/snapshot.js";
import { TargetError } from "../refs/target.js";

const log = getLogger("primitive.see");

// ─────────────────────────────────────────────────────────────
// Public types
// ─────────────────────────────────────────────────────────────

export type WaitFor =
  | "load"
  | "domcontentloaded"
  | "networkidle"
  | { type: "selector"; selector: string };

/**
 * Optional persona-shaped hints. `see` accepts only the navigational fields
 * it needs; full Persona objects from `personas/*.yaml` are forward-compatible
 * (extra fields are ignored).
 */
export interface SeePersonaHints {
  id?: string;
  viewport?: { width: number; height: number };
  locale?: string;
  timezone?: string;
  user_agent?: string;
  network_profile?: string;
}

export interface SeeOptions {
  /** Target URL. Required. */
  url: string;
  /** When set, run a single vision call to answer this question about the page. */
  goal?: string;
  /** Persona-shaped navigational hints. Optional. */
  persona?: SeePersonaHints;
  /**
   * Page wait strategy after navigation. Default: the `load` event, then up
   * to 3 s for the page to settle (see `page-settle.ts`); the result sets
   * `may_still_be_loading` when it had not. An explicit value is used as is.
   */
  waitFor?: WaitFor;
  /** Override viewport. Default: persona viewport, else 1280x800. */
  viewport?: { width: number; height: number };
  /** Full-page screenshot vs viewport-only. Default true. */
  fullPage?: boolean;
  /**
   * A close-up of one element or area, in place of the screenshot of the
   * page. The page's layout is not measured then.
   */
  zoom?: ZoomOptions;
  /** Include DOM summary in the result. Default true, and false with `zoom`. */
  includeDom?: boolean;
  /**
   * List the page's visible, usable controls with a number each, in place of
   * those in the DOM summary. The numbers stand for the elements as long as
   * the page stays open, so they are of use in a browser session.
   */
  refs?: boolean;
  /** Include console errors in the result. Default true. */
  includeConsole?: boolean;
  /** Per-navigation timeout ms. Default 30000. */
  timeoutMs?: number;
  /** Run headless. Default true. */
  headless?: boolean;
  /** Which browser to open the page in. Default Chromium; another one has to be installed (`pixelcheck install firefox`). */
  browser?: BrowserName;
  /** Where to write per-call artifacts (one subdir per `see`). Default: `$AUDIT_SEES_DIR` or `~/.pixelcheck/sees/`. */
  artifactsRoot?: string;
  /** Critic model id. Default `DEFAULT_CRITIC_MODEL`. */
  criticModel?: string;

  /**
   * Rubric-based visual scoring (ADR-034). Controls whether the
   * VisualCollector runs after the page is captured, populating
   * `result.diagnostics.visual`.
   *
   * - `'off'` (default): never invoke. The other diagnostics dimensions
   *   are passive observers (whitebox / performance) so they always
   *   collect; visual scoring costs real LLM money so it requires
   *   explicit opt-in.
   * - `'auto'`: invoke only when `goal` is supplied — the host call was
   *   already going to make a vision call, so the visual scoring is
   *   bundled in.
   * - `'eager'`: invoke unconditionally. Matches ADR-034's
   *   "always-collect" stance for callers running a full audit.
   */
  visualScoring?: import("../visual-collector.js").VisualScoringMode;
  /** Built-in rubrics for visual scoring. Default `["aesthetic"]`. */
  visualRubrics?: import("./judge.js").JudgeOptions["rubrics"];
  /** Caller-supplied criteria appended after rubric criteria. */
  visualCustomCriteria?: import("./judge.js").JudgeOptions["customCriteria"];
  /** Vision model used for visual scoring. Default `DEFAULT_JUDGE_MODEL`. */
  visualModel?: string;

  /**
   * Rules that answer requests of the page in place of the server, first
   * match first. In a browser session they stay for the calls after this
   * one, until a call gives others, or `[]` for none.
   */
  mocks?: readonly MockRule[] | CheckedMocks;
  /**
   * Take the browser offline once the page has loaded, rules included, and
   * look at the page then. In a browser session it stays offline until a
   * call passes `false`.
   */
  offline?: boolean;

  /**
   * Result cache. Only applied when `goal` is set, because
   * without a goal `see` makes no LLM call and a cached snapshot
   * could mislead the caller with stale page state, and never with
   * `mocks` or `offline`. Defaults: cache
   * enabled (except that localhost and private network addresses are not cached unless this is `true`), no bust, TTL from env.
   */
  cache?: boolean;
  cacheBust?: boolean;
  cacheTtlMs?: number;

  /**
   * Replace the launch and the navigation. A browser session gives the page
   * it has open; tests give a stand-in. Returns the loaded `Page`, the
   * running list of console errors, and what ends this call's use of the
   * page: `close()` closes the browser of a one-shot call, and leaves a
   * session's open. Pass `cache: false` with it: a cached result would be
   * another browser's page.
   */
  _open?: OpenFn;
  /** Test seam: stub the vision call for note synthesis. */
  _callVision?: typeof callVision;
  /** For another primitive that captures with `see`: read more of the page before it closes. When it fails, so does the call. */
  _read?: (page: Page) => Promise<void>;
}

export interface SeeRefs {
  /** Visible, usable controls found, in frames and open shadow roots too. */
  total: number;
  /**
   * One per line: number, role, name and state, such as
   * `[e3] textbox "Email" (empty)`. A field's value is never given. `*`
   * before the number: not there when this page was last listed. Past 200
   * controls, the first 160 and the last 40.
   */
  list: string;
  /** All of them, when `list` leaves some out. */
  file?: string;
  /** Origins of other sites whose frames hold some of them. */
  frames?: string[];
  /** Why there is no list. */
  error?: string;
}

export interface SeeResult extends SimulationReport {
  schema_version: string;
  url_input: string;
  url_final: string;
  title: string;
  loaded_at: string;
  status: "ok" | "error";
  error?: string;
  /** Set when a browser session failed the call, such as `session_lost`, and `ref_stale` when `zoom` names a number that is not on this page any more. */
  error_code?: string;
  /** The browser the page was opened in. Absent for Chromium. */
  browser?: OtherBrowser;
  dom: DomResult | null;
  console: { errors_count: number; errors: ConsoleError[] } | null;
  screenshot: {
    path: string;
    sha256: string;
    bytes?: number;
    width?: number;
    height?: number;
  } | null;
  /** What the screenshot shows, when it is a close-up. */
  zoom?: ZoomInfo;
  /** The page's controls by number. Only with `refs: true`. */
  refs?: SeeRefs;
  /** Page width against the viewport; absent when the page could not be measured, and with `zoom`. */
  layout?: PageLayout;
  /** Set only in an MCP reply that holds the screenshot as an image. */
  inline_image?: InlineImageInfo;
  /** True when the default wait ended with the page still changing or
   *  showing a loading indicator, or, with that wait, when the page changed
   *  between its screenshot and the reads that follow it. Absent otherwise. */
  may_still_be_loading?: boolean;
  /** A CAPTCHA, a check of the browser or a refusal in place of the page asked for, or a blank page and why. Absent for an ordinary page. */
  page_problem?: PageProblem;
  /** File names of the downloads that started, at most five. No file is saved. */
  downloads?: string[];
  /** What a caller should know of how the page opened, or of its downloads. */
  warning?: string;
  note: string | null;
  /** Set only in an MCP reply to a call with a goal that no model answered. */
  goal_for_caller?: string;
  /** Visual state detected from screenshot (loading / ready / error / empty / partial). */
  visual_state?: "loading" | "ready" | "error" | "empty" | "partial";
  /** Key interactive elements detected from screenshot with approximate positions. */
  key_elements?: Array<{
    label: string;
    type: string;
    region: "top-left" | "top-center" | "top-right" | "center-left" | "center" | "center-right" | "bottom-left" | "bottom-center" | "bottom-right";
    obscured?: boolean;
  }>;
  persona_id: string;
  artifacts_dir: string;
  cost_usd: number;
  duration_ms: number;
  /** Result-cache annotation. Absent when caching not applicable. */
  cache?: ResultCacheMeta;
  /** Multi-dimensional audit diagnostics (ADR-034). Populated
   *  by the WhiteboxCollector when one is attached via defaultOpen.
   *  Test seams that supply a custom `_open` without a collector get
   *  no diagnostics field. */
  diagnostics?: {
    collected_at: "always" | "on_failure";
    popups?: import("../whitebox-collector.js").PopupSnapshot[];
    network?: import("../whitebox-collector.js").NetworkLog;
    cookies?: import("../whitebox-collector.js").CookieData[];
    storage?: import("../whitebox-collector.js").StorageSnapshot;
    /** Core Web Vitals + page-load + resource metrics (ADR-034).
     *  Mirrors the PerformanceSignal shape from the existing
     *  PerformanceSignalCollector in src/agent/signals/performance.ts. */
    performance?: import("../../agent/signals/performance.js").PerformanceSignal;
    /** Rubric-based vision scoring (ADR-034). Only populated
     *  when `cfg.visualScoring` opts in (default `'off'`) — this is
     *  the only diagnostics dimension that costs LLM money. */
    visual?: import("../result-schema.js").VisualScoring;
  };
}

export type OpenFn = (cfg: {
  url: string;
  viewport: { width: number; height: number };
  locale: string;
  timezone: string;
  userAgent?: string;
  networkProfile?: string;
  headless: boolean;
  browser?: BrowserName;
  timeoutMs: number;
  waitFor: WaitFor;
  /** Wait for the page to settle after `load` (the default wait). */
  settle?: boolean;
  mocks?: CheckedMocks;
  offline?: boolean;
  /** Called with the page before it opens the address. */
  onPage?: (page: Page) => void;
}) => Promise<{
  page: Page;
  /** False when the settle step ran out of time. Absent when it did not run. */
  settled?: boolean;
  /** What the caller should know of how the page opened. */
  warning?: string;
  consoleErrors: ConsoleError[];
  /** Optional WhiteboxCollector attached on `defaultOpen`. Test seams
   *  may omit it; the see primitive then skips diagnostics. (ADR-034) */
  whitebox?: import("../whitebox-collector.js").WhiteboxCollector;
  /** Optional PerformanceSignalCollector attached on `defaultOpen`.
   *  Test seams may omit it. (ADR-034) */
  performance?: import("../../agent/signals/performance.js").PerformanceSignalCollector;
  close: () => Promise<void>;
}>;

// ─────────────────────────────────────────────────────────────
// Defaults
// ─────────────────────────────────────────────────────────────

export const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;
export const DEFAULT_LOCALE = "en-US";
export const DEFAULT_TIMEZONE = "UTC";
export const DEFAULT_PERSONA_ID = "see-default-desktop";
export const DEFAULT_CRITIC_MODEL: string = DEFAULT_MODELS.critic;

/** Resolve the artifacts root with env override. */
export function defaultArtifactsRoot(): string {
  const envDir = process.env.AUDIT_SEES_DIR;
  if (envDir && envDir.length > 0) return envDir;
  return path.join(pixelcheckHome(), "sees");
}

function makeRunDir(root: string): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const rand = crypto.randomBytes(3).toString("hex");
  const dir = path.join(root, `${ts}-${rand}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// ─────────────────────────────────────────────────────────────
// Primitive
// ─────────────────────────────────────────────────────────────

/**
 * Build the cache-key inputs for a `see` call. Extracted so callers
 * (and tests) can reason about exactly what makes two calls equivalent
 * for caching purposes. Excludes timeout / headless / artifactsRoot —
 * those affect performance / file location, not the observable result.
 */
function seeCacheKeyInputs(opts: CheckedSeeOptions): unknown {
  const persona = opts.persona ?? {};
  return {
    url: opts.url,
    goal: opts.goal,
    waitFor: opts.waitFor ?? DEFAULT_WAIT_CACHE_KEY,
    fullPage: opts.fullPage ?? true,
    zoom: opts.zoom,
    includeDom: opts.includeDom ?? !opts.zoom,
    includeConsole: opts.includeConsole ?? true,
    viewport: opts.viewport ?? persona.viewport ?? { width: 1280, height: 800 },
    locale: persona.locale ?? DEFAULT_LOCALE,
    timezone: persona.timezone ?? DEFAULT_TIMEZONE,
    // The page loads at this speed, so what it shows at another is another result.
    network_profile: persona.network_profile,
    user_agent: persona.user_agent,
    persona_id: persona.id,
    ...browserField(opts.browser),
    critic_model: opts.criticModel ?? DEFAULT_CRITIC_MODEL,
    // ADR-034: visual scoring inputs alter the result envelope
    // (diagnostics.visual changes verdicts/findings) so they must be
    // part of the cache key.
    visual_scoring: opts.visualScoring ?? "off",
    visual_rubrics: opts.visualRubrics,
    visual_custom_criteria: opts.visualCustomCriteria,
    visual_model: opts.visualModel,
  };
}

type CheckedSeeOptions = Omit<SeeOptions, "mocks"> & { mocks?: CheckedMocks };

export async function see({ mocks, ...given }: SeeOptions): Promise<SeeResult> {
  const opts: CheckedSeeOptions = mocks === undefined ? given : { ...given, mocks: checkMocks(mocks) };
  // Cache only when a goal triggered a vision call. Without a goal,
  // see makes no LLM call and the result is a fresh page snapshot —
  // serving a cached one would mislead callers with possibly-stale
  // state.
  // A simulated page is no answer about the real one, now or later.
  const simulated = opts.offline === true || (opts.mocks?.rules.length ?? 0) > 0;
  // Nor do numbers stand for anything once their page is gone.
  const eligible = typeof opts.goal === "string" && opts.goal.length > 0 && !simulated && opts.refs !== true;
  if (!eligible) {
    return computeSee(opts);
  }
  return withResultCache<SeeResult>({
    primitive: "see",
    cacheKeyInputs: seeCacheKeyInputs(opts),
    cacheEnabled: cacheEnabledFor(opts.cache, opts.url),
    cacheBust: opts.cacheBust,
    ttlMs: opts.cacheTtlMs,
    compute: () => computeSee(opts),
  });
}

async function computeSee(opts: CheckedSeeOptions): Promise<SeeResult> {
  const t0 = Date.now();
  const startedAt = new Date().toISOString();

  const persona = opts.persona ?? {};
  const personaId = persona.id ?? DEFAULT_PERSONA_ID;
  const viewport = opts.viewport ?? persona.viewport ?? { ...DEFAULT_VIEWPORT };
  const locale = persona.locale ?? DEFAULT_LOCALE;
  const timezone = persona.timezone ?? DEFAULT_TIMEZONE;
  const userAgent = persona.user_agent;
  const waitFor: WaitFor = opts.waitFor ?? "load";
  // Only the default wait gets the settle step; an explicit value is kept as is.
  const settle = opts.waitFor === undefined;
  const headless = opts.headless ?? true;
  const timeoutMs = opts.timeoutMs ?? 30000;
  const includeDom = opts.includeDom ?? !opts.zoom;
  const includeConsole = opts.includeConsole ?? true;
  const fullPage = opts.fullPage ?? true;
  const artifactsRoot = opts.artifactsRoot ?? defaultArtifactsRoot();
  fs.mkdirSync(artifactsRoot, { recursive: true, mode: 0o700 });
  const runDir = makeRunDir(artifactsRoot);

  let urlFinal = opts.url;
  let title = "";
  let dom = null as SeeResult["dom"];
  let consoleSection: SeeResult["console"] = null;
  let screenshot = null as SeeResult["screenshot"];
  let zoom: ZoomInfo | undefined;
  let refs: SeeRefs | undefined;
  let note: string | null = null;
  let layout: PageLayout | undefined;
  let mayStillBeLoading = false;
  let pageProblem: PageProblem | undefined;
  let visualState: SeeResult["visual_state"] = undefined;
  let keyElements: SeeResult["key_elements"] = undefined;
  let costUsd = 0;
  let status: SeeResult["status"] = "ok";
  let errorMsg: string | undefined;
  let errorCode: string | undefined;
  /** ADR-034 — populated from WhiteboxCollector inside the
   *  inner try, surfaced on the result if collection succeeded. */
  let diagnostics: SeeResult["diagnostics"] = undefined;
  let context: BrowserContext | undefined;
  const downloads = new Downloads();
  let started: DownloadReport | undefined;
  let openedWarning: string | undefined;

  try {
    const open = opts._open ?? defaultOpen;
    const opened = await open({
      url: opts.url,
      viewport,
      locale,
      timezone,
      userAgent,
      networkProfile: persona.network_profile,
      headless,
      browser: opts.browser,
      timeoutMs,
      waitFor,
      settle,
      mocks: opts.mocks,
      offline: opts.offline,
      onPage: (page) => {
        context = page.context();
        downloads.listen(page);
      },
    });
    mayStillBeLoading = opened.settled === false;
    try {
      const page = opened.page;
      throwIfCallCancelled();
      // The page may have sent the browser somewhere the guard refuses
      // since it settled.
      await throwIfGuardRefused(page);

      // Everything the result says of the page, its address included, is read
      // here, in one go.
      const screenshotPath = path.join(runDir, "screenshot.png");
      let buf: Buffer = Buffer.alloc(0);
      const read = async (): Promise<CaptureChange> => {
        // A full-page screenshot does not scroll, so content drawn only when
        // it scrolls into view would be missing from it. An explicit wait_for
        // is used as is: the page is captured as it stands then, without the
        // seconds the scroll takes.
        if (fullPage && settle && (!opts.zoom || (await needsWholePage(page, opts.zoom)))) await scrollForLazyContent(page, { returnTo: "start" });
        const start = await startCapture(page, opts.url);
        ({ url: urlFinal, title } = start);
        if (opts.zoom) ({ png: buf, info: zoom } = await captureZoom(page, opts.zoom));
        else buf = await screenshotMasked(page, { fullPage, type: "png" });
        screenshot = saveCapture(buf, screenshotPath);

        dom = null;
        if (includeDom) {
          try {
            const summary = await withinReadLimit(
              readDomSummary(page, undefined, undefined, { withoutControls: opts.refs === true }),
              "summarizing its content",
            );
            dom = domResult(summary);
          } catch (err) {
            log.warn(
              { err: err instanceof Error ? err.message : String(err) },
              "see: DOM summary extraction failed",
            );
          }
        }

        if (opts.refs) {
          try {
            refs = saveRefs(await withinReadLimit(takeRefs(page), "listing its controls"), runDir);
          } catch (err) {
            throwIfCallCancelled();
            refs = { total: 0, list: "", error: `The controls could not be listed: ${describeError(err)}` };
            log.warn({ err: refs.error }, "see: listing the controls failed");
          }
        }

        await opts._read?.(page);

        // Measured after the DOM summary so the summary's page calls keep
        // their order; a measuring failure leaves `layout` absent.
        if (!opts.zoom) layout = await captureLayout({ page, runDir, fullPage, mainCapture: screenshot });
        return changeSinceCapture(page, start);
      };
      const reading = await readWhole(page, {
        read,
        settle: async (requests) => {
          throwIfCallCancelled();
          await throwIfGuardRefused(page);
          return settleReplaced(page, requests, settle);
        },
      });
      // A page still changing gives a result whose parts disagree; say it may
      // still be loading. An explicit wait_for never sets the field.
      if (settle) mayStillBeLoading = reading.again ? reading.changing : mayStillBeLoading || reading.changing;

      if (includeConsole) {
        const errs = opened.consoleErrors.slice();
        consoleSection = { errors_count: consoleErrorCount(opened.consoleErrors), errors: errs };
      }

      // Or while it was read: then what was read may be the guard's answer.
      await throwIfGuardRefused(page);

      if (opts.goal) {
        // The answer to the goal is what the caller asked for. When the
        // vision call fails, or answers with nothing, the call failed:
        // say why and where the screenshot is, and leave `note` null.
        try {
          const noteResult = await synthesizeNote({
            buf,
            goal: opts.goal,
            model: opts.criticModel ?? DEFAULT_CRITIC_MODEL,
            callVisionImpl: opts._callVision ?? callVision,
          });
          costUsd += noteResult.costUsd;
          if (noteResult.text.length === 0) {
            throw new Error(noteResult.noAnswer ?? "the vision model returned an empty answer");
          }
          note = noteResult.text;
        } catch (err) {
          status = "error";
          errorMsg = describeGoalFailure(err, screenshotPath);
          log.warn({ err: errorMsg }, "see: answering the goal failed");
        }
      }

      // Visual state + key-elements detection. This makes its OWN vision call,
      // so it must only run when a goal is set — otherwise a goal-less `see`
      // (documented as 0 LLM cost, and snapshot-cacheable) would silently pay
      // for a Sonnet call on every snapshot. Gating on goal restores the
      // "0 cost without goal" contract and the goal-less cache.
      // Skipped after a failed goal answer: the same model would fail the
      // same way, and the call has already failed.
      const hasGoalForVisualState =
        typeof opts.goal === "string" && opts.goal.length > 0;
      if (buf && hasGoalForVisualState && status === "ok") {
        try {
          const vsResult = await detectVisualState({
            buf,
            model: opts.criticModel ?? DEFAULT_CRITIC_MODEL,
            callVisionImpl: opts._callVision ?? callVision,
          });
          visualState = vsResult.visual_state;
          keyElements = vsResult.key_elements;
          costUsd += vsResult.costUsd;
        } catch (err) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, "see: visual state detection failed");
        }
      }

      // ADR-034: collect diagnostics before context.close().
      // Always-collect, never-skip (see ADR rationale). Test seams that omit
      // a collector simply leave the corresponding sub-field absent.
      const visualMode = opts.visualScoring ?? "off";
      const visualDecision = shouldScore({
        mode: visualMode,
        hasGoal: Boolean(opts.goal),
      });
      const visualEnabled = visualMode !== "off";
      if (opened.whitebox || opened.performance || visualEnabled) {
        diagnostics = { collected_at: "always" };
        if (opened.whitebox) {
          try {
            const wb = await opened.whitebox.collect();
            diagnostics.popups = wb.popups;
            diagnostics.network = wb.network;
            diagnostics.cookies = wb.cookies;
            diagnostics.storage = wb.storage;
          } catch (wbErr) {
            log.warn(
              { err: wbErr instanceof Error ? wbErr.message : String(wbErr) },
              "see: whitebox diagnostics collection failed",
            );
          }
        }
        if (opened.performance) {
          try {
            diagnostics.performance = await opened.performance.snapshot();
          } catch (perfErr) {
            log.warn(
              { err: perfErr instanceof Error ? perfErr.message : String(perfErr) },
              "see: performance diagnostics collection failed",
            );
          }
        }
        // ADR-034: rubric-based visual scoring. Only invoked when
        // the caller opts in (`'auto'` with goal, or `'eager'`). On skip
        // we still emit a shaped envelope explaining why no scoring ran.
        if (visualEnabled) {
          const collector = new VisualCollector({
            rubrics: opts.visualRubrics,
            customCriteria: opts.visualCustomCriteria,
            model: opts.visualModel,
            callVisionImpl: opts._callVision,
          });
          if (!visualDecision.run) {
            diagnostics.visual = collector.skip(visualDecision.reason);
          } else if (!screenshot) {
            diagnostics.visual = collector.skip("no_screenshot");
          } else {
            try {
              const buf = fs.readFileSync(screenshot.path);
              diagnostics.visual = await collector.score(buf);
              costUsd += diagnostics.visual.cost_usd;
            } catch (visErr) {
              log.warn(
                { err: visErr instanceof Error ? visErr.message : String(visErr) },
                "see: visual scoring failed",
              );
              diagnostics.visual = collector.skip("vision_error");
            }
          }
        }
      }

      pageProblem = await findPageProblem(page, {
        stillLoading: mayStillBeLoading,
        consoleErrors: opened.consoleErrors,
        network: diagnostics?.network,
      });
      started = downloads.taken();
      openedWarning = opened.warning;
    } finally {
      await opened.close().catch(() => {});
    }
  } catch (err) {
    status = "error";
    errorMsg = describeError(err, { url: opts.url });
    errorCode = err instanceof TargetError ? err.code : undefined;
    if (isGuardStop(err)) {
      // What was read may be the guard's answer in place of the page.
      urlFinal = opts.url;
      title = "";
      dom = null;
      screenshot = null;
      zoom = undefined;
      refs = undefined;
      pageProblem = undefined;
      layout = undefined;
    }
    log.warn(
      { err: errorMsg, url: opts.url, runDir },
      "see: navigation failed",
    );
  } finally {
    downloads.stop();
  }

  const durationMs = Date.now() - t0;
  const warning = [openedWarning, started?.warning].filter(Boolean).join(" ");
  return {
    schema_version: RESULT_SCHEMA_VERSION,
    url_input: opts.url,
    url_final: urlFinal,
    title,
    loaded_at: startedAt,
    status,
    error: errorMsg,
    ...(errorCode === undefined ? {} : { error_code: errorCode }),
    ...browserField(opts.browser),
    dom,
    console: consoleSection,
    screenshot,
    ...(zoom ? { zoom } : {}),
    ...(refs ? { refs } : {}),
    ...(layout ? { layout } : {}),
    // Also after a failure, which a rule may be the reason for.
    ...(context ? takeSimulation(context) : {}),
    ...(mayStillBeLoading ? { may_still_be_loading: true } : {}),
    ...(pageProblem ? { page_problem: pageProblem } : {}),
    ...(started ? { downloads: started.downloads } : {}),
    ...(warning ? { warning } : {}),
    note,
    ...(visualState ? { visual_state: visualState } : {}),
    ...(keyElements?.length ? { key_elements: keyElements } : {}),
    persona_id: personaId,
    artifacts_dir: runDir,
    cost_usd: costUsd,
    duration_ms: durationMs,
    ...(diagnostics ? { diagnostics } : {}),
  };
}

// ─────────────────────────────────────────────────────────────
// Internals
// ─────────────────────────────────────────────────────────────

function saveRefs(found: PageRefs, runDir: string): SeeRefs {
  const cut = found.total > REFS_FIRST + REFS_LAST;
  const file = path.join(runDir, "refs.txt");
  if (cut) fs.writeFileSync(file, refsFile(found), { mode: 0o600 });
  return {
    total: found.total,
    list: refLines(found),
    ...(cut ? { file } : {}),
    ...(found.origins.length > 0 ? { frames: found.origins } : {}),
  };
}

/** Throws when the vision call fails; the caller records the failure. */
async function synthesizeNote(args: {
  buf: Buffer;
  goal: string;
  model: string;
  callVisionImpl: typeof callVision;
}): Promise<{ text: string; noAnswer?: string; costUsd: number }> {
  const compressed = await compressForVisionMulti(args.buf);
  const multiImage = compressed.length > 1;
  const resp: VisionResponse = await args.callVisionImpl({
    model: args.model,
    systemPrompt:
      "You are a careful UI observer. Answer the user's question about the page in 1-3 sentences. Cite only what you can actually see. If the question cannot be answered from what is shown, say so plainly. Do not speculate or invent.",
    userPrompt: multiImage ? args.goal + MULTI_IMAGE_PROMPT_NOTE : args.goal,
    images: compressed.map((c) => ({
      base64: c.base64,
      mediaType: c.mediaType,
    })),
    maxTokens: 512,
  });
  return { text: resp.text.trim(), noAnswer: resp.noAnswer, costUsd: resp.costUsd };
}

/**
 * One line saying why the goal went unanswered, where the screenshot is,
 * and that the caller can look at it directly. `see` calls the Anthropic
 * API for vision, so a missing ANTHROPIC_API_KEY means there is no vision
 * model at all.
 */
function describeGoalFailure(err: unknown, screenshotPath: string): string {
  if (isMissingApiKeyError(err)) {
    return `No vision model is available to answer the goal: ANTHROPIC_API_KEY is not set. The screenshot is at ${screenshotPath}; open that image to look at the page yourself.`;
  }
  // A recognised failure (a rejected key, no credit, rate limit) leads with
  // what to do about it; the API's own reply follows as the detail.
  const [summary = "", ...rest] = describeError(err).split("\n");
  const detail = rest.find((line) => line.startsWith("Detail: "));
  const reason = `The vision call that answers the goal failed: ${summary.replace(/\.$/, "")}.${detail ? ` ${detail.replace(/\.$/, "")}.` : ""}`;
  return `${reason} The screenshot is at ${screenshotPath}; open that image to look at the page yourself.`;
}


async function detectVisualState(args: {
  buf: Buffer;
  model: string;
  callVisionImpl: typeof callVision;
}): Promise<{
  visual_state: SeeResult["visual_state"];
  key_elements: SeeResult["key_elements"];
  costUsd: number;
}> {
  // Deliberately single-image (not compressForVisionMulti): this detects
  // overall load state ("loading" / "ready" / "error") and maps key elements
  // onto a 3x3 viewport grid — both assume ONE frame, which slicing would
  // break. compressForVision still enforces the 8000px hard limit.
  const compressed = await compressForVision(args.buf);
  const resp: VisionResponse = await args.callVisionImpl({
    model: args.model,
    systemPrompt: `You are a UI state analyzer. Given a screenshot, respond ONLY with valid JSON (no markdown, no explanation):
{
  "visual_state": "loading" | "ready" | "error" | "empty" | "partial",
  "key_elements": [
    { "label": "element text or purpose", "type": "button|link|input|nav|modal|form", "region": "top-left|top-center|top-right|center-left|center|center-right|bottom-left|bottom-center|bottom-right", "obscured": false }
  ]
}
Rules:
- visual_state: "ready" if page looks fully loaded and functional, "loading" if spinner/skeleton visible, "error" if error message/crash visible, "empty" if blank or no content, "partial" if some content loaded but parts missing
- key_elements: list up to 5 most important interactive elements. "obscured" = true if the element is partially hidden by a popup/overlay/banner
- region: divide the viewport into a 3x3 grid, report which cell the element center falls in`,
    userPrompt: "Analyze this page screenshot.",
    images: [{ base64: compressed.base64, mediaType: compressed.mediaType }],
    maxTokens: 512,
  });

  let parsed: unknown;
  try {
    const raw = resp.text.replace(/```json?\n?/g, "").replace(/```/g, "").trim();
    parsed = JSON.parse(raw);
  } catch {
    log.warn("see: could not parse visual state JSON, falling back");
    return { visual_state: undefined, key_elements: undefined, costUsd: resp.costUsd };
  }
  return { ...keepContractValues(parsed), costUsd: resp.costUsd };
}

/**
 * Keep only what the result contract allows from the model's answer: one of
 * the five states, and elements with a label, a type and one of the nine grid
 * cells (at most five, unknown keys dropped). The model does not always
 * follow its instructions, and the reply is validated against the published
 * schema, so anything else is left out rather than passed on.
 */
function keepContractValues(parsed: unknown): {
  visual_state: SeeResult["visual_state"];
  key_elements: SeeResult["key_elements"];
} {
  const answer = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  const state = VisualStateSchema.safeParse(answer.visual_state);
  const elements = Array.isArray(answer.key_elements)
    ? answer.key_elements
        .flatMap((element: unknown) => {
          const checked = KeyElementSchema.safeParse(element);
          return checked.success ? [checked.data] : [];
        })
        .slice(0, KEY_ELEMENTS_MAX)
    : [];
  const dropped =
    (answer.visual_state !== undefined && !state.success) ||
    (Array.isArray(answer.key_elements) && elements.length < Math.min(answer.key_elements.length, KEY_ELEMENTS_MAX));
  if (dropped) log.warn("see: left out visual state values the result contract does not allow");
  return {
    visual_state: state.success ? state.data : undefined,
    key_elements: elements.length > 0 ? elements : undefined,
  };
}

const defaultOpen: OpenFn = (cfg) => launchAndOpenPage(cfg);
