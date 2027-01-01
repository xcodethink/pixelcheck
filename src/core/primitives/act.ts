/**
 * `act` primitive — execute a sequence of actions on a URL.
 *
 * Intent: an AI agent (Claude Code etc.) wants to "do" something on a page —
 * click, type, screenshot, ask the page a natural-language question — and
 * get back a structured per-step record plus a final DOM summary, console
 * errors, and a final screenshot.
 *
 * Engine selection (auto):
 *   - If any step is `{ type: "act" }`, the session runs on Stagehand
 *     (~5 s cold-start) so the natural-language action can be resolved by
 *     Stagehand's act() AI call.
 *   - Otherwise the session runs on raw Playwright (~1 s cold-start), the
 *     same fast path used by `see`. Pure-Playwright steps (goto / click /
 *     fill / press / wait / wait_for / scroll / screenshot) are fully
 *     deterministic and need no LLM.
 *
 * `note { goal }` always runs through `callVision` directly. It does not
 * require Stagehand and works with either engine.
 *
 * Cost-guard: every LLM-bearing step (`act` via Stagehand, `note` via
 * `callVision`) flows through `callVision` / Stagehand's own LLM client.
 * `callVision` is wired to the cost ledger and per-run AsyncLocalStorage.
 * MCP-side dispatch wraps every tool call in `withCostRun`, so two parallel
 * `act` invocations get independent run snapshots.
 *
 * Failure semantics: `stop_on_error: true` (default) breaks the loop on
 * first failure and marks subsequent steps as `skipped`. `false` keeps
 * going — useful for "best effort" exploratory sequences.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type BrowserContext, type JSHandle, type Page } from "playwright";

import { requireAgentComponent } from "../agent-component.js";
import { pixelcheckHome } from "../home-dir.js";
import { getLogger } from "../logger.js";
import { findPageProblem, type PageProblem } from "../block-page.js";
import { sentBeforeClosing, sentBeforeTimeout, TIMEOUT_MAYBE_APPLIED, UnconfirmedKeyError } from "../action-timeout.js";
import { BROWSER_TITLE, browserField, errorPageOf, refuseUnsupported, type BrowserName, type OtherBrowser } from "../browser/browser-name.js";
import { CLOSE_LIMIT_MS, closeNow, markerOf, waitAtMost } from "../browser/close-on-cancel.js";
import { launchAndOpenPage, navigationWaitUntil, openPageOnBrowser } from "../browser/open-page.js";
import { NO_DIALOG_WARNING, watchDialogs, type DialogAnswer, type DialogReport, type DialogWatch } from "../dialogs.js";
import { Downloads } from "../downloads.js";
import { actOnFirstMatch, severalMatched } from "../first-match.js";
import { gotoChecked, isGuardStop, throwIfGuardRefused } from "../net-guard/navigation.js";
import { beginChainFor } from "../net-guard/scope.js";
import { endsWithCall, isCallCancelled, orCancelled, throwIfCallCancelled } from "../call-scope.js";
import { clipFirstLine, COVERED, coveredBy, describeError, foundNothing } from "../error-text.js";
import { checkSaveTest, saveTest, type SavedTest, type SaveTest } from "../codegen/save-test.js";
import type { FieldFacts } from "../codegen/redact-values.js";
import { givenTexts, type RecordedRun, type StepFacts } from "../codegen/playwright-test.js";
import { headingsToCheck, readFieldInPage, RunTrace, type ReadField } from "../codegen/run-trace.js";
import { DEFAULT_MODELS } from "../models.js";
import { checkMocks, rulesOf, setOffline, takeSimulation, type CheckedMocks, type MockRule, type SimulationReport } from "../mocks.js";
import { stagehandActFailure } from "../stagehand-act-result.js";
import { domResult, FIELD_TERMS, readDomSummary, type DomResult } from "../../agent/dom-summary.js";
import {
  captureLayout,
  changeSinceCapture,
  freeCapturePath,
  readWhole,
  saveCapture,
  startCapture,
  type CaptureChange,
  type PageLayout,
} from "../page-capture.js";
import type { InlineImageInfo } from "../image.js";
import { scrollForLazyContent } from "../lazy-scroll.js";
import {
  dragOnto,
  goBack,
  hoverOver,
  OperationError,
  SelectorError,
  selectOptions,
  uploadFiles,
  type OptionChoice,
} from "../page-operations.js";
import { PAGE_READ_LIMIT_MS, PageNotAnsweringError, withinReadLimit } from "../page-read-limit.js";
import {
  checkTargets,
  FIND_WAIT_MS,
  inWords,
  keepKeyToSites,
  labelToClick,
  locate,
  TargetError,
  type DragEnd,
  type ElementTarget,
  type Located,
  type PossibleTarget,
} from "../refs/target.js";
import { callVision, MISSING_API_KEY_MESSAGE, type VisionResponse } from "../llm.js";
import { compressForVisionMulti, MULTI_IMAGE_PROMPT_NOTE } from "../image.js";
import { RESULT_SCHEMA_VERSION } from "../result-schema.js";
import type { ConsoleError } from "../types.js";
import {
  DEFAULT_LOCALE,
  DEFAULT_TIMEZONE,
  DEFAULT_VIEWPORT,
  type SeePersonaHints,
  type WaitFor,
} from "./see.js";
import { VisualCollector, shouldScore } from "../visual-collector.js";
import { meterStagehandCall } from "../stagehand-spend.js";
import { consoleErrorCount } from "../console-errors.js";
import { maskingSettled, screenshotMasked } from "../masked-screenshot.js";
import { settleAfterStep, settleReplaced } from "../page-settle.js";
import { Tabs, type TabNews } from "../tabs.js";
import { redactUrl } from "../url-redaction.js";
import { VaultError } from "../vault/errors.js";
import type { FilledSecret, SecretToFill } from "../vault/fill.js";
import type { SecretField } from "../vault/keychain.js";
import { refuseReadingOut } from "../vault/read-out.js";

export { dialogWarning } from "../dialogs.js";
export { strictViolationCount } from "../first-match.js";

const log = getLogger("primitive.act");

// ─────────────────────────────────────────────────────────────
// Public types
// ─────────────────────────────────────────────────────────────

/**
 * One action. Any of them can say how to answer the dialogs that open during
 * it. One that works on an element names it by a `selector`, by its role and
 * name (`find`) or, in a browser session, by the number `see` gave it (`ref`).
 */
export type ActStep = DialogAnswer & ActStepAction<ElementTarget, PossibleTarget, DragEnd>;

/** A step whose elements have been looked up: each has a selector. */
export type SelectorStep = DialogAnswer & ActStepAction<{ selector: string }, { selector?: string }, string>;

type ActStepAction<On, PerhapsOn, End> =
  | { type: "goto"; url: string; wait_for?: WaitFor; timeout_ms?: number }
  | ({ type: "click"; timeout_ms?: number } & On)
  | ({ type: "fill"; value: string; timeout_ms?: number } & On)
  /** Type a password, or the user name with it, that the caller knows only by its name. */
  | ({ type: "fill_secret"; secret: string; field: SecretField; timeout_ms?: number } & On)
  | ({ type: "press"; key: string; timeout_ms?: number } & PerhapsOn)
  /** Put the pointer over an element, and give what that opens a moment. */
  | ({ type: "hover"; timeout_ms?: number } & On)
  /** Choose in a `<select>`: by one of `label`, `value` and `index`, an array for several. */
  | ({ type: "select"; timeout_ms?: number } & OptionChoice & On)
  /** Give a file field, or the button that opens one, files of the project folder. */
  | ({ type: "upload"; files: string[]; timeout_ms?: number } & On)
  /** Drag the element `from` names onto the one `to` names. */
  | { type: "drag"; from: End; to: End; timeout_ms?: number }
  /** List the open tabs, or go on in another, or close one (the current one by default). */
  | { type: "tab"; do: "list" | "switch" | "close"; index?: number; timeout_ms?: number }
  /** Go back one page in the tab. */
  | { type: "back"; timeout_ms?: number }
  /** Cut the browser's connection, rules (`mocks`) included, or give it back with `offline: false`. */
  | { type: "offline"; offline?: boolean }
  | { type: "wait"; ms: number }
  | {
      type: "wait_for";
      selector: string;
      state?: "visible" | "attached" | "hidden";
      timeout_ms?: number;
    }
  | ({ type: "scroll"; delta_y?: number; to_bottom?: boolean; timeout_ms?: number } & PerhapsOn)
  | { type: "screenshot"; label?: string; full_page?: boolean }
  | { type: "act"; instruction: string }
  | { type: "note"; goal: string };

export type ActStepKind = ActStep["type"];

export interface ActOptions {
  /** Target URL. Loaded before any step runs. */
  url: string;
  /** Sequence of actions to run, in order. */
  steps: ActStep[];
  /** Optional persona-shaped navigation hints. */
  persona?: SeePersonaHints;
  /** Override viewport (overrides persona viewport). */
  viewport?: { width: number; height: number };
  /** Final-screenshot full-page vs viewport-only. Default true. */
  fullPage?: boolean;
  /** Include final DOM summary. Default true. */
  includeDom?: boolean;
  /** Include captured console errors. Default true. */
  includeConsole?: boolean;
  /** Default per-action timeout (ms). Default 30000. */
  timeoutMs?: number;
  /**
   * Initial-navigation wait strategy. Default: the `load` event, then up to
   * 3 s for the page to settle; the result sets `may_still_be_loading` when
   * it had not. A click, fill, press or `act` step is then waited for in the
   * same way before the page is captured. An explicit value is used as is,
   * and no step is waited for. `goto` steps keep their own `wait_for`, which
   * defaults to `load`.
   */
  waitFor?: WaitFor;
  /** Run headless. Default true. */
  headless?: boolean;
  /** Which browser to work in. Default Chromium, the only one for `act` steps. See `SeeOptions.browser`. */
  browser?: BrowserName;
  /** Stop the loop on first error and skip remaining steps. Default true. */
  stopOnError?: boolean;
  /** Where to write per-call artifacts. Default `$AUDIT_ACTS_DIR` or `~/.pixelcheck/acts/`. */
  artifactsRoot?: string;
  /** Critic model for `note` steps. Default {@link DEFAULT_CRITIC_MODEL}. */
  criticModel?: string;
  /** Force the engine. Default: auto (stagehand if any `act` step, else playwright). */
  engine?: ActEngine;
  /** Rules that answer requests of the page in place of the server. See `SeeOptions.mocks`. */
  mocks?: readonly MockRule[] | CheckedMocks;
  /** Take the browser offline once the page has loaded, before the first step. See `SeeOptions.offline`. */
  offline?: boolean;
  /** Write the steps to the project as a Playwright test when all of them worked. */
  saveTest?: SaveTest;

  /**
   * Rubric-based visual scoring (ADR-034). See `SeeOptions.visualScoring`
   * for the full mode semantics. `'auto'` mode invokes when any step in the
   * sequence supplies a `goal` (e.g. a `note` step). Default `'off'`.
   */
  visualScoring?: import("../visual-collector.js").VisualScoringMode;
  /** Built-in rubrics for visual scoring. Default `["aesthetic"]`. */
  visualRubrics?: import("./judge.js").JudgeOptions["rubrics"];
  /** Caller-supplied criteria appended after rubric criteria. */
  visualCustomCriteria?: import("./judge.js").JudgeOptions["customCriteria"];
  /** Vision model used for visual scoring. Default `DEFAULT_JUDGE_MODEL`. */
  visualModel?: string;

  /** Replace how the page is opened: by a browser session, which has it open, or by a test. See `SeeOptions._open`. */
  _open?: PlaywrightOpenFn;
  /** What a session's browser was started with, for the test the call is saved as. */
  _settings?: { locale: string; timezone: string; userAgent?: string };
  /** Told what a `fill` step typed and into which field, undefined when that could not be read: what is typed is a secret then. */
  _typed?: (value: string, field: FieldFacts | undefined) => void;
  /** Carries out a `fill_secret` step. Only a browser session with a saved profile has it, and without it such a step is refused. */
  _fillSecret?: FillSecret;
  /** Set in a browser session, whose pages keep the numbers `see` gave. `mayWorkIn` says in frames of which addresses a step may do something. */
  _session?: { mayWorkIn?: (url: string) => boolean };
  /** Told which elements a step works on, in words, when it named them by number or by role and name. */
  _worksOn?: (step: number, elements: readonly string[]) => void;
  // ── Test seams (same pattern as see / cost-guard) ────────────
  /** Replace the Stagehand open path. */
  _openStagehand?: StagehandOpenFn;
  /** Replace the vision call used by `note` steps. */
  _callVision?: typeof callVision;
}

export type FillSecret = (page: Page, step: SecretToFill, limitMs: number) => Promise<FilledSecret>;

export type ActEngine = "playwright" | "stagehand";

export interface ActStepResult {
  index: number;
  type: ActStepKind;
  status: "ok" | "error" | "skipped";
  duration_ms: number;
  error?: string;
  /**
   * `timeout_maybe_applied`: the time ran out after the action was sent to
   * the page, so it may have taken effect. `covered`: something lies over the
   * element, as `error` says. `ref_stale`: its number is not of this page any
   * more. After the last two nothing was done.
   */
  error_code?: string;
  screenshot?: { path: string; sha256: string; bytes?: number; width?: number; height?: number };
  note?: string;
  /** The page's address after the step, credentials redacted. Only on a step
   *  during which that address changed. */
  navigated_to?: string;
  /**
   * What the step has to tell besides its status. Any step can have
   * `warning`, `dialogs` (what the page's dialogs said and how they were
   * answered), `opened_tabs` and `downloads`; a `tab` step has `tabs`, a
   * `select` step `selected` or, when it failed, `options`, an `upload` step
   * `uploaded`, and one whose `find` fits several elements or none has
   * `controls`, those it may have meant.
   */
  output?: unknown;
  cost_usd: number;
}

export interface ActResult extends SimulationReport {
  schema_version: string;
  url_input: string;
  url_final: string;
  title: string;
  started_at: string;
  finished_at: string;
  status: "ok" | "error";
  error?: string;
  /** What kind of failure it was, when the caller has to act on it: the failed step's `error_code`, or a browser session's. */
  error_code?: string;
  /** The browser the page was opened in. Absent for Chromium. */
  browser?: OtherBrowser;
  engine: ActEngine;
  steps: ActStepResult[];
  dom: DomResult | null;
  console: { errors_count: number; errors: ConsoleError[] } | null;
  screenshot: { path: string; sha256: string; bytes?: number; width?: number; height?: number } | null;
  /** Page width against the viewport at the end; absent when it could not be measured. */
  layout?: PageLayout;
  /** Set only in an MCP reply that holds the screenshot as an image. */
  inline_image?: InlineImageInfo;
  /** True when the default wait on the first navigation, or the wait for
   *  what a step started before a capture, ended with the page still
   *  changing or showing a loading indicator, or, with that wait, when the
   *  page changed between the final screenshot and the reads that follow
   *  it. Absent otherwise. */
  may_still_be_loading?: boolean;
  /** A CAPTCHA, a check of the browser or a refusal in place of the page asked for, or a blank page and why. Absent for an ordinary page. */
  page_problem?: PageProblem;
  /** What became of `saveTest`: the file, or why there is none. */
  saved_test?: SavedTest;
  persona_id: string;
  artifacts_dir: string;
  cost_usd: number;
  duration_ms: number;
  /** Multi-dimensional audit diagnostics (ADR-034). Populated
   *  by WhiteboxCollector when default open paths are used. */
  diagnostics?: {
    collected_at: "always" | "on_failure";
    popups?: import("../whitebox-collector.js").PopupSnapshot[];
    network?: import("../whitebox-collector.js").NetworkLog;
    cookies?: import("../whitebox-collector.js").CookieData[];
    storage?: import("../whitebox-collector.js").StorageSnapshot;
    /** Core Web Vitals + page-load + resource metrics (ADR-034). */
    performance?: import("../../agent/signals/performance.js").PerformanceSignal;
    /** Rubric-based vision scoring (ADR-034). Only populated
     *  when `cfg.visualScoring` opts in (default `'off'`). */
    visual?: import("../result-schema.js").VisualScoring;
  };
}

// ─────────────────────────────────────────────────────────────
// Open-function shapes (test seams)
// ─────────────────────────────────────────────────────────────

export interface OpenedPlaywright {
  page: Page;
  context: BrowserContext | null;
  /** False when the settle step ran out of time. Absent when it did not run. */
  settled?: boolean;
  /** What the caller should know of how the page opened. */
  warning?: string;
  consoleErrors: ConsoleError[];
  /** Optional WhiteboxCollector attached on default open paths. Test
   *  seams may omit it; act then skips diagnostics (ADR-034). */
  whitebox?: import("../whitebox-collector.js").WhiteboxCollector;
  /** Optional PerformanceSignalCollector attached on default open paths.
   *  Test seams may omit it (ADR-034). */
  performance?: import("../../agent/signals/performance.js").PerformanceSignalCollector;
  close: () => Promise<void>;
  /** Told when the call goes on in another tab: a browser session keeps it for its next call. */
  usePage?: (page: Page) => void;
}

export interface OpenedStagehand extends OpenedPlaywright {
  /** Run a Stagehand AI act() call against the active page. */
  stagehandAct: (instruction: string) => Promise<unknown>;
  /**
   * What the `stagehandAct` calls since the last call to this cost, in
   * USD, and reset to 0. The default open path meters each call; a test
   * seam may leave this out, and then a step reports 0.
   */
  takeSpendUsd?: () => number;
}

export type PlaywrightOpenFn = (cfg: OpenConfig) => Promise<OpenedPlaywright>;
export type StagehandOpenFn = (cfg: OpenConfig) => Promise<OpenedStagehand>;

export interface OpenConfig {
  url: string;
  viewport: { width: number; height: number };
  locale: string;
  timezone: string;
  userAgent?: string;
  /** The persona's network profile (`slow-3g`, `3g`, ...), emulated on the page. */
  networkProfile?: string;
  headless: boolean;
  browser?: BrowserName;
  timeoutMs: number;
  waitFor: WaitFor;
  /** Wait for the page to settle after `load` (the default wait). */
  settle?: boolean;
  /** Called with the new page before it navigates, to listen for what happens while it loads. */
  onPage?: (page: Page) => void;
  mocks?: CheckedMocks;
  offline?: boolean;
  /** There is a step for the model, which is asked for its key before the browser opens. */
  hasInstruction?: boolean;
}

// ─────────────────────────────────────────────────────────────
// Defaults
// ─────────────────────────────────────────────────────────────

export const DEFAULT_PERSONA_ID = "act-default-desktop";
export const DEFAULT_CRITIC_MODEL: string = DEFAULT_MODELS.critic;

/** Resolve the artifacts root with env override. */
export function defaultArtifactsRoot(): string {
  const envDir = process.env.AUDIT_ACTS_DIR;
  if (envDir && envDir.length > 0) return envDir;
  return path.join(pixelcheckHome(), "acts");
}

/** Pick the engine for a given step list. */
export function pickEngine(steps: ActStep[]): ActEngine {
  return steps.some((s) => s.type === "act") ? "stagehand" : "playwright";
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

export async function act(opts: ActOptions): Promise<ActResult> {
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
  const includeDom = opts.includeDom ?? true;
  const includeConsole = opts.includeConsole ?? true;
  const fullPage = opts.fullPage ?? true;
  const stopOnError = opts.stopOnError ?? true;
  const engine: ActEngine = opts.engine ?? pickEngine(opts.steps);
  const mocks = opts.mocks && checkMocks(opts.mocks);
  if (opts.saveTest) checkSaveTest(opts.saveTest, opts.steps);
  if (!opts._fillSecret && opts.steps.some((step) => step.type === "fill_secret")) {
    throw new VaultError(
      "A fill_secret step works only in a browser session that was opened with a `profile` and `sites`. Nothing was run.\n" +
        "Pass a new `session` name with both. The sign-in is then saved, and the password is needed only once.",
    );
  }
  checkTargets(opts.steps, { inSession: opts._session !== undefined });

  const artifactsRoot = opts.artifactsRoot ?? defaultArtifactsRoot();
  fs.mkdirSync(artifactsRoot, { recursive: true, mode: 0o700 });
  const runDir = makeRunDir(artifactsRoot);

  const stepResults: ActStepResult[] = [];
  /** The steps that ran, their elements by selector, for the test they are saved as. */
  const ran: SelectorStep[] = [];
  let urlFinal = opts.url;
  let title = "";
  let dom = null as ActResult["dom"];
  let consoleSection: ActResult["console"] = null;
  let finalScreenshot = null as ActResult["screenshot"];
  let layout: PageLayout | undefined;
  let mayStillBeLoading = false;
  let pageProblem: PageProblem | undefined;
  let costUsd = 0;
  let status: ActResult["status"] = "ok";
  let errorMsg: string | undefined;
  let errorCode: string | undefined;
  /** ADR-034 — populated from WhiteboxCollector when default open
   *  paths are used. Test seams that omit `whitebox` get no diagnostics. */
  let diagnostics: ActResult["diagnostics"] = undefined;
  // Set once the guard refused where the page went: while it opened, during
  // a step, or while the final page was read. What was read of the page may
  // then be the guard's answer in its place. No later step runs, nothing
  // more is read, and the reply carries no page fields: they are cleared in
  // one place, before the return, whichever way the refusal was found.
  let refused = false;

  // Both listen from the moment the page exists, so a dialog it opens or a
  // download it starts while it loads is counted too; a test seam that does
  // not call `onPage` gets the listeners once the page is open.
  let dialogs: DialogWatch | undefined;
  const downloads = new Downloads();
  let context: BrowserContext | undefined;
  let trace: RunTrace | undefined;
  /** The page the call ended on, for the test it is saved as, and how large the pages were. */
  let end: RecordedRun["end"] | undefined;
  let size = viewport;
  try {
    const opened = await openSession(engine, {
      onPage: (p) => {
        dialogs = watchDialogs(p);
        downloads.listen(p);
        context = p.context();
      },
      mocks,
      offline: opts.offline,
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
      _open: opts._open,
      hasInstruction: opts.steps.some((s) => s.type === "act"),
      _openStagehand: opts._openStagehand,
    });
    mayStillBeLoading = opened.settled === false;
    // Requests are counted from before the first step, so that one a click
    // sends at once is waited for. An explicit wait_for waits for no step.
    const tabs = new Tabs(opened.page, opened.context, {
      consoleErrors: opened.consoleErrors,
      downloads,
      settle,
      onSwitch: opened.usePage,
    });

    try {
      let address = safePageUrl(tabs.page, opts.url);
      let aborted = false;
      const watch = (dialogs ??= watchDialogs(tabs.page));
      if (opts.saveTest) trace = new RunTrace(tabs.page, opened.context);
      const whileLoading = watch.taken({ whileLoading: true });
      // Addresses the caller chose; going back to one is no page's idea.
      const given = [opts.url];

      for (let i = 0; i < opts.steps.length; i++) {
        const step = opts.steps[i]!;
        if (aborted) {
          stepResults.push({
            index: i,
            type: step.type,
            status: "skipped",
            duration_ms: 0,
            cost_usd: 0,
          });
          continue;
        }
        throwIfCallCancelled();
        const page = tabs.page;
        if (step.type === "goto") given.push(step.url);
        watch.answerFor(step);
        const began = Date.now();
        const looked = await lookUp(step, i, page, { defaultTimeoutMs: timeoutMs, session: opts._session, forTest: trace !== undefined });
        let facts: StepFacts | undefined;
        if ("step" in looked) {
          ran.push(looked.step);
          const found = looked.elements.map((e) => e.found);
          if (found.some(Boolean)) opts._worksOn?.(i, looked.elements.map((e) => (e.found ? inWords(e.found) : e.selector)));
          facts = await trace?.before(looked.step, page, found);
        }
        let result = !("step" in looked)
          ? looked
          : await runStep({
              ...looked,
              began,
              facts,
              index: i,
              page,
              tabs,
              given,
              opened,
              runDir,
              defaultTimeoutMs: timeoutMs,
              criticModel: opts.criticModel ?? DEFAULT_CRITIC_MODEL,
              callVisionImpl: opts._callVision ?? callVision,
              engine,
              onGuardStop: () => {
                refused = true;
              },
              typed: opts._typed,
              fillSecret: opts._fillSecret,
            });
        if (result.status === "ok") {
          const settled = tabs.requests && changesPage(step) && isCapturedNext(opts.steps, i)
            ? await settleAfterStep(tabs.page, tabs.requests)
            : true;
          if (!settled && !isClosed(tabs.page)) mayStillBeLoading = true;
          // The dialog the step was told to answer may come a moment later.
          else if (step.on_dialog) await until(() => watch.any, DIALOG_WAIT_MS);
        }
        const news = await tabs.news(changesPage(step), result.duration_ms);
        // The page may have gone somewhere the guard refuses during the step
        // (a link it clicked, a redirect it waited through), whether or not
        // the step itself succeeded. The step then fails with what was
        // refused, and what it read of the page (a note, a screenshot,
        // Stagehand's output) is dropped: it may be the guard's answer.
        try {
          await throwIfGuardRefused(tabs.page);
        } catch (err) {
          if (!isGuardStop(err)) throw err;
          refused = true;
          result = {
            index: result.index,
            type: result.type,
            status: "error",
            duration_ms: result.duration_ms,
            error: describeError(err, { action: step.type }),
            ...(result.error_code ? { error_code: result.error_code } : {}),
            cost_usd: result.cost_usd,
          };
        }
        const now = safePageUrl(tabs.page, address);
        // The browser's own error page is not somewhere the step led to,
        // and another tab's address is not where this one went.
        if (now !== address && tabs.page === page && !refused && !(await errorPageOf(page))) {
          result = { ...result, navigated_to: redactUrl(now) };
        }
        address = now;
        if (i === 0) result = withDialogs(result, whileLoading);
        if (i === 0 && !refused) result = withNews(result, { warning: opened.warning });
        const during = watch.taken();
        result = withDialogs(result, during);
        if (step.on_dialog && !during && result.status === "ok") result = withNews(result, { warning: NO_DIALOG_WARNING });
        if (!refused) result = withTabNews(result, news);
        if (facts) await trace!.after(ran.at(-1)!, facts, tabs.page, during);
        stepResults.push(result);
        costUsd += result.cost_usd;
        if ((result.status === "error" && stopOnError) || refused) {
          aborted = true;
        }
      }

      throwIfCallCancelled();
      watch.answerFor({});
      const page = tabs.page;
      if (!refused) {
        // The page may have gone somewhere the guard refuses since the last step.
        await throwIfGuardRefused(page);

        // A step may have saved a capture named `screenshot` already.
        const capturePath = freeCapturePath(runDir, "screenshot");
        // Everything the result says of the page, its address included, is
        // read here, in one go.
        const read = async (): Promise<CaptureChange> => {
          // A full-page screenshot does not scroll, so content drawn only
          // when it scrolls into view would be missing from it. An explicit
          // wait_for is used as is: the page is captured as it stands then.
          // A screenshot or note step scrolls either way.
          if (fullPage && settle) await scrollForLazyContent(page, { returnTo: "start" });
          const start = await startCapture(page, opts.url);
          ({ url: urlFinal, title } = start);

          finalScreenshot = null;
          try {
            const buf = await screenshotMasked(page, { fullPage, type: "png" });
            finalScreenshot = saveCapture(buf, capturePath);
          } catch (err) {
            log.warn(
              { err: err instanceof Error ? err.message : String(err) },
              "act: final screenshot failed",
            );
          }

          dom = null;
          if (includeDom) {
            try {
              const summary = await withinReadLimit(readDomSummary(page), "summarizing its content");
              dom = domResult(summary);
            } catch (err) {
              log.warn(
                { err: err instanceof Error ? err.message : String(err) },
                "act: DOM summary extraction failed",
              );
            }
          }

          // Measured after the DOM summary so the summary's page calls keep
          // their order; a measuring failure leaves `layout` absent.
          layout = await captureLayout({ page, runDir, fullPage, mainCapture: finalScreenshot });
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
        // A page still changing gives a result whose parts disagree; say it
        // may still be loading. An explicit wait_for never sets the field.
        if (settle) mayStillBeLoading = reading.again ? reading.changing : mayStillBeLoading || reading.changing;

        if (includeConsole) {
          const errs = tabs.consoleErrors;
          consoleSection = { errors_count: consoleErrorCount(errs), errors: errs.slice() };
        }

        // Or while it was read: then what was read may be the guard's answer.
        await throwIfGuardRefused(page);
      }

      if (stepResults.some((s) => s.status === "error")) {
        status = "error";
        const firstErr = stepResults.find((s) => s.status === "error")!;
        errorMsg = stepFailure(firstErr);
        errorCode = firstErr.error_code;
      }

      // ADR-034: collect diagnostics before context.close().
      const visualMode = opts.visualScoring ?? "off";
      // act has no top-level `goal`; `'auto'` triggers if any step is a `note`
      // step (which itself makes a vision call, so bundling visual scoring
      // costs only one extra call).
      const hasNoteStep = opts.steps.some((s) => s.type === "note");
      const visualDecision = shouldScore({
        mode: visualMode,
        hasGoal: hasNoteStep,
      });
      const visualEnabled = visualMode !== "off";
      // After a refusal the popups, network log and storage may hold the
      // guard's answer, and the reply would drop them: none is collected.
      if (!refused && (opened.whitebox || opened.performance || visualEnabled)) {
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
              "act: whitebox diagnostics collection failed",
            );
          }
        }
        // Measured in the tab the call opened, and said of no other.
        if (opened.performance && page === opened.page) {
          try {
            diagnostics.performance = await opened.performance.snapshot();
          } catch (perfErr) {
            log.warn(
              { err: perfErr instanceof Error ? perfErr.message : String(perfErr) },
              "act: performance diagnostics collection failed",
            );
          }
        }
        if (visualEnabled) {
          const collector = new VisualCollector({
            rubrics: opts.visualRubrics,
            customCriteria: opts.visualCustomCriteria,
            model: opts.visualModel,
            callVisionImpl: opts._callVision,
          });
          if (!visualDecision.run) {
            diagnostics.visual = collector.skip(visualDecision.reason);
          } else if (!finalScreenshot) {
            diagnostics.visual = collector.skip("no_screenshot");
          } else {
            try {
              const buf = fs.readFileSync(finalScreenshot.path);
              diagnostics.visual = await collector.score(buf);
              costUsd += diagnostics.visual.cost_usd;
            } catch (visErr) {
              log.warn(
                { err: visErr instanceof Error ? visErr.message : String(visErr) },
                "act: visual scoring failed",
              );
              diagnostics.visual = collector.skip("vision_error");
            }
          }
        }
      }

      if (!refused) {
        pageProblem = await findPageProblem(page, {
          stillLoading: mayStillBeLoading,
          consoleErrors: tabs.consoleErrors,
          network: diagnostics?.network,
        });
      }

      if (trace && status === "ok" && !refused) {
        const headings = dom?.headings ?? (await withinReadLimit(readDomSummary(page), "summarizing its content").then((s) => s.headings ?? [], () => []));
        size = page.viewportSize() ?? viewport;
        end = { url: urlFinal, headings: await headingsToCheck(page, headings, givenTexts({ url: opts.url, steps: ran })) };
      }

      // What happened after the last step that ran, while the page was being
      // read, captured and its diagnostics collected, is told on that step.
      const last = stepResults.filter((s) => s.status !== "skipped").length - 1;
      if (last >= 0) {
        stepResults[last] = withDialogs(stepResults[last]!, watch.taken());
        if (!refused) stepResults[last] = withTabNews(stepResults[last]!, await tabs.news(false));
      }

      // The last check comes after the last read of the page: diagnostics
      // read it too, and a page that went where the guard refuses while they
      // were collected may have put the guard's answer in them.
      if (!refused) await throwIfGuardRefused(page);
    } finally {
      tabs.stop();
      dialogs?.stop();
      await opened.close().catch(() => {});
    }
  } catch (err) {
    dialogs?.stop();
    downloads.stop();
    status = "error";
    // A page that stopped answering in the middle of an action fails the
    // reads after it too. That the action may have taken effect is what the
    // caller must know, not which read failed first.
    const unsure = stepResults.find((s) => s.error_code === TIMEOUT_MAYBE_APPLIED);
    errorMsg = unsure && !isGuardStop(err) ? stepFailure(unsure) : describeError(err, { url: opts.url });
    errorCode = unsure?.error_code;
    if (isGuardStop(err)) refused = true;
    log.warn({ err: errorMsg, url: opts.url, runDir }, "act: navigation failed");
  }

  if (refused) {
    // What was read may be the guard's answer in place of the page.
    urlFinal = opts.url;
    title = "";
    dom = null;
    consoleSection = null;
    finalScreenshot = null;
    layout = undefined;
    mayStillBeLoading = false;
    pageProblem = undefined;
    diagnostics = undefined;
  }

  const started = opts._settings ?? { locale, timezone, userAgent };
  // Nobody waits for the test of a call that was cancelled.
  const savedTest =
    opts.saveTest && !isCallCancelled()
      ? saveTest(opts.saveTest, {
          url: opts.url,
          waitFor: opts.waitFor,
          offline: opts.offline,
          steps: ran,
          facts: trace?.facts ?? [],
          rules: context ? rulesOf(context) : [],
          settings: {
            ...(size.width !== DEFAULT_VIEWPORT.width || size.height !== DEFAULT_VIEWPORT.height ? { viewport: size } : {}),
            ...(started.locale !== DEFAULT_LOCALE ? { locale: started.locale } : {}),
            ...(started.timezone !== DEFAULT_TIMEZONE ? { timezoneId: started.timezone } : {}),
            ...(started.userAgent !== undefined ? { userAgent: started.userAgent } : {}),
          },
          networkProfile: persona.network_profile,
          ...(browserField(opts.browser).browser ? { browser: BROWSER_TITLE[opts.browser!] } : {}),
          durationMs: Date.now() - t0,
          results: stepResults,
          problem: pageProblem,
          end,
        })
      : undefined;

  const finishedAt = new Date().toISOString();
  return {
    schema_version: RESULT_SCHEMA_VERSION,
    url_input: opts.url,
    url_final: urlFinal,
    title,
    started_at: startedAt,
    finished_at: finishedAt,
    status,
    error: errorMsg,
    ...(errorCode ? { error_code: errorCode } : {}),
    ...browserField(opts.browser),
    engine,
    steps: stepResults,
    dom,
    console: consoleSection,
    screenshot: finalScreenshot,
    ...(layout ? { layout } : {}),
    // Also after a failure, which a rule may be the reason for.
    ...(context ? takeSimulation(context) : {}),
    ...(mayStillBeLoading ? { may_still_be_loading: true } : {}),
    ...(pageProblem ? { page_problem: pageProblem } : {}),
    ...(savedTest ? { saved_test: savedTest } : {}),
    persona_id: personaId,
    artifacts_dir: runDir,
    cost_usd: costUsd,
    duration_ms: Date.now() - t0,
    ...(diagnostics ? { diagnostics } : {}),
  };
}

// ─────────────────────────────────────────────────────────────
// Step execution
// ─────────────────────────────────────────────────────────────

/** A step whose elements were looked up: each by a selector, in the order the step names them. */
interface LookedUp {
  step: SelectorStep;
  elements: Located[];
}

interface LookUpOptions {
  defaultTimeoutMs: number;
  session: ActOptions["_session"];
  forTest: boolean;
}

/** Look up the elements of a step before it begins. One that has none to work on is failed here. */
async function lookUp(step: ActStep, index: number, page: Page, { defaultTimeoutMs, session, forTest }: LookUpOptions): Promise<LookedUp | ActStepResult> {
  const began = Date.now();
  const mayWorkIn = session?.mayWorkIn;
  const own = "timeout_ms" in step ? step.timeout_ms : undefined;
  const options = { limitMs: own ?? defaultTimeoutMs, findMs: own ?? Math.min(defaultTimeoutMs, FIND_WAIT_MS), mayWorkIn, forTest, inSession: session !== undefined };
  const asOne = async (given: DragEnd | ElementTarget): Promise<Located> => locate(page, typeof given === "string" ? { selector: given } : given, options);
  try {
    // Looking for what a selector matches is an answer already.
    await refuseReadingOut(page, selectorsOf(step));
    if (step.type === "drag") {
      if (typeof step.from !== "string" || typeof step.to !== "string" || mayWorkIn) await maskingSettled(page);
      const from = await asOne(step.from);
      const to = await asOne(step.to);
      return { step: { ...step, from: from.selector, to: to.selector }, elements: [from, to] };
    }
    const target = targetOf(step);
    if (!target) {
      if (step.type === "press" && mayWorkIn) await keepKeyToSites(page, mayWorkIn);
      return { step: step as SelectorStep, elements: [] };
    }
    // Masking a screenshot changes the fields for a moment.
    if (target.selector === undefined || mayWorkIn) await maskingSettled(page);
    const element = await asOne(target);
    return { step: { ...step, selector: element.selector } as unknown as SelectorStep, elements: [element] };
  } catch (err) {
    return failedStep(err, step, { index, began });
  }
}

/** The element a step names to work on. What `wait_for` waits for is none: it may not be there. */
function targetOf(step: ActStep): ElementTarget | undefined {
  if (step.type === "wait_for" || (step.type === "scroll" && step.to_bottom)) return undefined;
  const { selector, ref, find } = step as PossibleTarget;
  return selector === undefined && ref === undefined && find === undefined ? undefined : ({ selector, ref, find } as ElementTarget);
}

/** A step that failed with `caught`. `elements` are those it worked on, which are called by how the caller named them. */
function failedStep(
  caught: unknown,
  step: Pick<ActStep, "type">,
  { index, began, elements = [], costUsd = 0 }: { index: number; began: number; elements?: readonly Located[]; costUsd?: number },
): ActStepResult {
  const about = caught instanceof SelectorError ? caught : undefined;
  const err = about ? about.reason : caught;
  // `aria-ref=e1` is not to be found in `aria-ref=e12`.
  const said = (text: string): string => elements.reduce((t, { selector, shown, found }) => (found ? t.replace(new RegExp(`${selector}(?!\\d)`, "g"), () => shown) : t), text);
  const selector = about?.selector ?? (step as { selector?: string }).selector;
  const code = sentBeforeTimeout(err) ? TIMEOUT_MAYBE_APPLIED : err instanceof TargetError ? err.code : coveredBy(err) !== undefined ? COVERED : undefined;
  return {
    index,
    type: step.type,
    status: "error",
    duration_ms: Date.now() - began,
    cost_usd: costUsd,
    error: said(describeError(err, { action: step.type, selector: selector === undefined ? undefined : said(selector) })),
    ...(code !== undefined ? { error_code: code } : {}),
    ...(err instanceof OperationError && err.output ? { output: err.output } : {}),
  };
}

/** How long a page has to answer when a step found no element on it. */
const ANSWER_WAIT_MS = 1_000;

/** Set when a step found nothing because the page does not answer: its selector may be right. */
async function whyNotFound({ page, step }: Pick<RunStepCtx, "page" | "step">): Promise<PageNotAnsweringError | undefined> {
  if (typeof page.evaluate !== "function") return undefined;
  const { selector = "the element" } = step as { selector?: string };
  try {
    await withinReadLimit(page.evaluate(() => true), `looking for ${clipFirstLine(selector, 50)}`, ANSWER_WAIT_MS);
  } catch (err) {
    if (err instanceof PageNotAnsweringError) return err;
  }
  return undefined;
}

interface RunStepCtx {
  step: SelectorStep;
  /** The elements it works on, in the order it names them. */
  elements: readonly Located[];
  /** When the step began: finding its elements is part of it. */
  began: number;
  /** Set when the call is saved as a test: what the step found, for its code. */
  facts?: StepFacts;
  index: number;
  /** The tab the step works in. */
  page: Page;
  tabs: Tabs;
  /** The addresses the caller gave so far. */
  given: readonly string[];
  opened: OpenedPlaywright | OpenedStagehand;
  runDir: string;
  defaultTimeoutMs: number;
  criticModel: string;
  callVisionImpl: typeof callVision;
  engine: ActEngine;
  /** Told when the step failed because the guard refused its page (a
   *  goto step finds that itself), which also left the page. */
  onGuardStop: () => void;
  typed: ActOptions["_typed"];
  fillSecret: FillSecret | undefined;
}

/** A failed step as the whole call's error: which step, and its own error. */
function stepFailure(step: ActStepResult): string {
  return clipFirstLine(`step ${step.index} (${step.type}): ${step.error ?? "unknown"}`);
}

/** Whether a step acts on the page, which may answer after the step has ended. */
function changesPage(step: ActStep): boolean {
  return step.type === "tab" ? step.do !== "list" : CHANGES_PAGE.has(step.type);
}

const CHANGES_PAGE: ReadonlySet<ActStepKind> = new Set(["click", "fill", "fill_secret", "press", "select", "upload", "drag", "back", "offline", "act"]);

/** How long a step with `on_dialog` waits for a dialog that has not opened when it is done. */
const DIALOG_WAIT_MS = 1_000;

async function until(met: () => boolean, limitMs: number): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!met() && Date.now() < deadline) await orCancelled(new Promise((resolve) => setTimeout(resolve, 50)));
}

/** A stand-in page, in a test, has no tab to close. */
function isClosed(page: Page): boolean {
  return typeof page.isClosed === "function" && page.isClosed();
}

/**
 * Whether the page is captured before another step acts on it: the next
 * step, scrolls aside, is a screenshot or a note, or there is none and the
 * final capture follows. Any other step waits for what it needs itself.
 */
function isCapturedNext(steps: ActStep[], index: number): boolean {
  const next = steps.slice(index + 1).find((s) => s.type !== "scroll");
  return next === undefined || next.type === "screenshot" || next.type === "note";
}

/** How much of a field's value a `fill` step shows when it differs. */
const FILL_VALUE_MAX = 100;
/** How long a `fill` step waits to read the field back. */
const FILL_READBACK_TIMEOUT_MS = 2000;

/** What a `click` or `fill` step adds to its result when the page did not take it as asked. */
interface StepNotice {
  /** How many elements the selector matched, when more than one. */
  matched?: number;
  /** What the field holds after a `fill`, when that is not the value filled. */
  value?: string;
  /** The full length of what the field holds, in characters. */
  value_length?: number;
  warning: string;
}

/**
 * The root element of the document a field is in, taken before a fill.
 * The read-back checks that the field is still in the document this root
 * belongs to: a navigation, a page restored from the back-forward cache
 * and `document.write` all replace it, and then nothing is read back.
 */
interface DocumentRoot {
  handle: JSHandle<HTMLElement>;
  /**
   * True when the root is the field's own document, which the selector
   * found at once (a selector can reach into a frame). False when the
   * field was not there yet and the root is the page's own document: a
   * handle can only be compared in the document it came from, so a field
   * that turns out to be in a frame is read back without the check.
   */
  ownDocument: boolean;
}

/**
 * Null when the page cannot give a root, or does not answer; then nothing
 * is read back. A locator's timeout covers finding the element, not the
 * script run on it, so each read also has the page read limit.
 */
async function documentRoot(page: Page, selector: string): Promise<DocumentRoot | null> {
  try {
    const handle = await withinReadLimit(
      page
        .locator(selector)
        .first()
        .evaluateHandle((el) => el.ownerDocument.documentElement, undefined, { timeout: 50 }),
      "finding the field's document",
    );
    return { handle, ownDocument: true };
  } catch {
    // Not there yet, or a stand-in page: use the page's document.
  }
  if (typeof page.evaluateHandle !== "function") return null;
  try {
    return {
      handle: await withinReadLimit(page.evaluateHandle(() => document.documentElement), "finding its document"),
      ownDocument: false,
    };
  } catch {
    return null;
  }
}

/** What a step's output can be given besides its own fields. */
interface StepNews extends Omit<TabNews, "warnings"> {
  dialogs?: DialogReport["dialogs"];
  warning?: string;
}

/**
 * Add news to a step's `output`: a warning after any it already has, and
 * the entries of a list after those there. An output that is not an object
 * (none of the step types gives one) is left as it is.
 */
function withNews(result: ActStepResult, news: StepNews): ActStepResult {
  const given = result.output ?? {};
  if (typeof given !== "object" || Array.isArray(given)) {
    log.warn({ step: result.index }, "act: what happened during a step was not added to its output");
    return result;
  }
  const output = { ...given } as Record<string, unknown>;
  for (const [key, value] of Object.entries(news)) {
    if (value === undefined || value === "") continue;
    const there = output[key];
    if (Array.isArray(value)) output[key] = Array.isArray(there) ? [...there, ...value] : value;
    else output[key] = typeof there === "string" && there !== "" ? `${there} ${value}` : value;
  }
  return Object.keys(output).length === 0 ? result : { ...result, output };
}

function withDialogs(result: ActStepResult, report: DialogReport | undefined): ActStepResult {
  return report ? withNews(result, report) : result;
}

function withTabNews(result: ActStepResult, { warnings, ...lists }: TabNews): ActStepResult {
  return withNews(result, { ...lists, warning: warnings.join(" ") });
}

/**
 * Read a field back after `fill`. Playwright's `fill` succeeds when it has
 * typed the value; a field may still cut it (`maxlength`), rewrite it (an
 * input mask) or put its old value back (a controlled component). The step
 * stays `ok` — that is the page working as written — and says what the
 * field holds. There is no notice when the value landed on a single match,
 * and `read` is null when the field could not be read.
 */
async function describeFill(
  page: Page,
  selector: string,
  wanted: string,
  root: DocumentRoot | null,
  matched: number,
): Promise<{ notice?: StepNotice; read: ReadField | null }> {
  let read: ReadField | null = null;
  try {
    const field = page.locator(selector).first();
    // One turn of the page's event loop first: a framework that re-renders
    // the field after the input event has done so by then. The field is
    // then looked up again, so a re-rendered one is the one read. The same
    // call says whether the field is in the page's own document.
    const inPageDocument = root
      ? await withinReadLimit(
          field.evaluate(
            () => new Promise<boolean>((resolve) => setTimeout(() => resolve(window === window.top), 0)),
            undefined,
            { timeout: FILL_READBACK_TIMEOUT_MS },
          ),
          "reading the filled field back",
        ).catch(() => null)
      : null;
    // Null when nothing matches the selector any more: the field is gone,
    // and a second lookup would only wait out a second time limit.
    if (root && inPageDocument !== null) {
      const compareWith = root.ownDocument || inPageDocument ? root.handle : null;
      read = await withinReadLimit(
        field.evaluate(readFieldInPage, { ...FIELD_TERMS, root: compareWith }, { timeout: FILL_READBACK_TIMEOUT_MS }),
        "reading the filled field back",
      );
    }
  } catch {
    // The field is gone, or the document the root belonged to is (the
    // fill navigated): there is nothing to compare.
    read = null;
  }
  const notice: StepNotice = { warning: "" };
  const warnings: string[] = [];
  if (matched > 1) {
    notice.matched = matched;
    warnings.push(severalMatched(matched, "filled"));
  }
  // A browser stores line breaks as "\n". An editable element's text is
  // read as rendered, where runs of white space may be collapsed or
  // replaced, so it is compared without its white space.
  const comparable = (s: string): string => {
    const lf = s.replace(/\r\n?/g, "\n");
    return read?.editable ? lf.replace(/\s+/g, " ").trim() : lf;
  };
  if (read && read.value !== null && comparable(read.value) !== comparable(wanted)) {
    const held = read.value;
    let shown = held;
    if (held.length > FILL_VALUE_MAX) {
      const code = held.charCodeAt(FILL_VALUE_MAX - 1);
      shown = held.slice(0, code >= 0xd800 && code <= 0xdbff ? FILL_VALUE_MAX - 1 : FILL_VALUE_MAX) + "…";
    }
    notice.value = read.sensitive ? "[redacted]" : shown;
    notice.value_length = held.length;
    warnings.push(
      "The field holds a different value than the one filled: the page cut, rewrote or refused it.",
    );
  }
  if (warnings.length === 0) return { read };
  notice.warning = warnings.join(" ");
  return { notice, read };
}

/**
 * How long the page may take to answer a step that waits for no element:
 * the step's own limit, up to the limit of any read of a page.
 */
function answerLimitMs(step: { timeout_ms?: number }): number {
  return Math.min(step.timeout_ms ?? PAGE_READ_LIMIT_MS, PAGE_READ_LIMIT_MS);
}

/** Every selector the caller gives with a step. */
function selectorsOf(step: ActStep): Array<string | undefined> {
  if (step.type === "drag") return [step.from, step.to].map((end) => (typeof end === "string" ? end : (end as PossibleTarget).selector));
  if (step.type === "goto") return [typeof step.wait_for === "object" ? step.wait_for.selector : undefined];
  return ["selector" in step ? step.selector : undefined];
}

async function runStep(ctx: RunStepCtx): Promise<ActStepResult> {
  const t0 = ctx.began;
  const base = {
    index: ctx.index,
    type: ctx.step.type,
    status: "ok" as const,
    duration_ms: 0,
    cost_usd: 0,
  };
  const limitMs = (step: { timeout_ms?: number }): number => step.timeout_ms ?? ctx.defaultTimeoutMs;
  const done = (output?: Record<string, unknown>): ActStepResult => ({
    ...base,
    duration_ms: Date.now() - t0,
    ...(output ? { output } : {}),
  });
  // What a Stagehand call spent, reported even when the step then fails.
  let spentUsd = 0;
  try {
    // A screenshot whose masking ran past the limit may still mask and put
    // back the page's fields: nothing types, clicks or submits until it has.
    await maskingSettled(ctx.page);
    switch (ctx.step.type) {
      case "goto": {
        const wait = navigationWaitUntil(ctx.step.wait_for);
        // A goto step is a URL the caller gave: the network guard starts a new chain.
        beginChainFor(ctx.page, ctx.step.url);
        let warning: string | undefined;
        await gotoChecked(
          ctx.page,
          ctx.step.url,
          {
            waitUntil: wait,
            timeout: ctx.step.timeout_ms ?? ctx.defaultTimeoutMs,
            ...endsWithCall(),
          },
          (told) => (warning = told),
        );
        if (
          typeof ctx.step.wait_for === "object" &&
          ctx.step.wait_for !== null &&
          ctx.step.wait_for.type === "selector"
        ) {
          await ctx.page.waitForSelector(ctx.step.wait_for.selector, {
            timeout: ctx.step.timeout_ms ?? ctx.defaultTimeoutMs,
            ...endsWithCall(),
          });
        }
        await throwIfGuardRefused(ctx.page);
        return {
          ...base,
          duration_ms: Date.now() - t0,
          output: { url: ctx.step.url, ...(warning ? { warning } : {}) },
        };
      }
      case "click": {
        const { selector } = ctx.step;
        const page = ctx.page;
        const limit = ctx.step.timeout_ms ?? ctx.defaultTimeoutMs;
        const onLabel = /^(checkbox|radio|switch)$/.test(ctx.elements[0]?.found?.role ?? "") ? await labelToClick(page, selector) : undefined;
        let matched = 1;
        if (onLabel) await onLabel.label.click({ position: onLabel.position, timeout: limit, ...endsWithCall() }).finally(() => onLabel.label.dispose().catch(() => undefined));
        else matched = await actOnFirstMatch(limit, (opts) => page.click(selector, opts));
        if (ctx.facts) Object.assign(ctx.facts, { matched: [matched], ...(onLabel ? { onLabel: true } : {}) });
        return {
          ...base,
          duration_ms: Date.now() - t0,
          ...(matched > 1 ? { output: { matched, warning: severalMatched(matched, "clicked") } } : {}),
        };
      }
      case "fill": {
        const { selector, value } = ctx.step;
        const page = ctx.page;
        const root = await documentRoot(page, selector);
        let field: ReadField | undefined;
        try {
          const matched = await actOnFirstMatch(ctx.step.timeout_ms ?? ctx.defaultTimeoutMs, (opts) =>
            page.fill(selector, value, opts),
          );
          const { notice, read } = await describeFill(page, selector, value, root, matched);
          field = read ?? undefined;
          if (ctx.facts) Object.assign(ctx.facts, { matched: [matched], ...(read ? { field: read } : {}) });
          return { ...base, duration_ms: Date.now() - t0, ...(notice ? { output: notice } : {}) };
        } finally {
          ctx.typed?.(value, field);
          await root?.handle.dispose().catch(() => undefined);
        }
      }
      case "fill_secret": {
        const { value, field, matched, changed } = await ctx.fillSecret!(ctx.page, ctx.step, limitMs(ctx.step));
        ctx.typed?.(value, field);
        if (ctx.facts) Object.assign(ctx.facts, { matched: [matched], field, typed: value });
        const warning = [
          ...(matched > 1 ? [severalMatched(matched, "filled")] : []),
          ...(changed ? ["The field holds a different value than the one filled: the page cut, rewrote or refused it."] : []),
        ].join(" ");
        return done(warning === "" ? undefined : { ...(matched > 1 ? { matched } : {}), warning });
      }
      case "press": {
        if (ctx.step.selector) {
          // Honour the per-step timeout while waiting for the target element,
          // same as click/fill — a slow-to-appear target shouldn't hang on
          // Playwright's default.
          await ctx.page
            .locator(ctx.step.selector)
            .first()
            .press(ctx.step.key, {
              timeout: ctx.step.timeout_ms ?? ctx.defaultTimeoutMs,
              ...endsWithCall(),
            });
        } else {
          // Without a selector there is no element to wait for, and so no
          // time limit: a key sent to a page that does not answer waits.
          const limitMs = answerLimitMs(ctx.step);
          try {
            await withinReadLimit(ctx.page.keyboard.press(ctx.step.key), "pressing a key", limitMs);
          } catch (err) {
            throw err instanceof PageNotAnsweringError ? new UnconfirmedKeyError(err, limitMs) : err;
          }
        }
        return { ...base, duration_ms: Date.now() - t0 };
      }
      case "hover":
        return done(await hoverOver(ctx.page, ctx.step.selector, limitMs(ctx.step), ctx.facts));
      case "select":
        return done(await selectOptions(ctx.page, ctx.step.selector, ctx.step, limitMs(ctx.step), ctx.facts));
      case "upload":
        return done(await uploadFiles(ctx.page, ctx.step.selector, ctx.step.files, limitMs(ctx.step), ctx.facts));
      case "drag":
        return done(await dragOnto(ctx.page, ctx.step.from, ctx.step.to, limitMs(ctx.step), ctx.facts));
      case "back": {
        const { page, given } = ctx;
        await goBack(page, limitMs(ctx.step), (url) => {
          if (given.some((g) => sameOrigin(g, url))) beginChainFor(page, url);
        });
        return done();
      }
      case "tab": {
        const { tabs, step } = ctx;
        if (step.do === "switch") {
          if (step.index === undefined) throw new Error('A tab step with do: "switch" needs index, the number of the tab.');
          await tabs.switchTo(step.index, limitMs(step));
        } else if (step.do === "close") await tabs.close(step.index);
        return done({ tabs: await tabs.list() });
      }
      case "offline":
        await withinReadLimit(setOffline(ctx.page.context(), ctx.step.offline ?? true), "changing its connection");
        return done();
      case "wait": {
        await orCancelled(ctx.page.waitForTimeout(ctx.step.ms));
        return { ...base, duration_ms: Date.now() - t0 };
      }
      case "wait_for": {
        await ctx.page.waitForSelector(ctx.step.selector, {
          state: ctx.step.state ?? "visible",
          timeout: ctx.step.timeout_ms ?? ctx.defaultTimeoutMs,
          ...endsWithCall(),
        });
        return { ...base, duration_ms: Date.now() - t0 };
      }
      case "scroll": {
        if (ctx.step.to_bottom) {
          await withinReadLimit(
            ctx.page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)),
            "scrolling it",
            answerLimitMs(ctx.step),
          );
        } else if (ctx.step.selector) {
          await ctx.page
            .locator(ctx.step.selector)
            .first()
            .scrollIntoViewIfNeeded({ timeout: ctx.step.timeout_ms ?? ctx.defaultTimeoutMs, ...endsWithCall() });
        } else if (typeof ctx.step.delta_y === "number") {
          const dy = ctx.step.delta_y;
          await withinReadLimit(
            ctx.page.evaluate((delta) => window.scrollBy(0, delta), dy),
            "scrolling it",
            answerLimitMs(ctx.step),
          );
        } else {
          // No to_bottom / selector / delta_y → there is nothing to scroll.
          // Reporting success would mask a misconfigured step; fail loudly
          // instead.
          throw new Error(
            "scroll step is a no-op: set one of to_bottom, selector, or delta_y",
          );
        }
        return { ...base, duration_ms: Date.now() - t0 };
      }
      case "screenshot": {
        const stepFullPage = ctx.step.full_page ?? true;
        // Ends where the page was, for the steps after this one.
        if (stepFullPage) await scrollForLazyContent(ctx.page, { returnTo: "start" });
        const buf = await screenshotMasked(ctx.page, {
          fullPage: stepFullPage,
          type: "png",
        });
        const safeLabel =
          (ctx.step.label ?? `step-${ctx.index}`).replace(/[^a-zA-Z0-9._-]/g, "-") || `step-${ctx.index}`;
        // Two labels can come out the same ("shot" twice, "a/b c" and
        // "a?b?c"): a later capture gets a name of its own.
        const filePath = freeCapturePath(ctx.runDir, safeLabel);
        return {
          ...base,
          duration_ms: Date.now() - t0,
          screenshot: saveCapture(buf, filePath),
        };
      }
      case "act": {
        const stagehandAct = (ctx.opened as OpenedStagehand).stagehandAct;
        if (typeof stagehandAct !== "function") {
          throw new Error(
            "act step requires the stagehand engine; engine resolution returned playwright",
          );
        }
        if (ctx.page !== ctx.opened.page) {
          throw new Error(
            "A natural-language act step works only in the tab the call opened, and the steps are in another one.\n" +
              "Use click, fill and the other fixed steps here, or switch back first.",
          );
        }
        let out: unknown;
        try {
          out = await stagehandAct(ctx.step.instruction);
        } finally {
          spentUsd = (ctx.opened as OpenedStagehand).takeSpendUsd?.() ?? 0;
        }
        // Stagehand reports an action it could not perform by resolving with
        // `success: false`, not by throwing. Record the step as an error so
        // `stopOnError` stops the sequence; retrying here is unsafe because
        // some of the reported actions may already have run.
        const notPerformed = stagehandActFailure(out);
        if (notPerformed) {
          return {
            ...base,
            status: "error",
            duration_ms: Date.now() - t0,
            cost_usd: spentUsd,
            error: notPerformed,
            output: out as unknown,
          };
        }
        return {
          ...base,
          duration_ms: Date.now() - t0,
          cost_usd: spentUsd,
          output: out as unknown,
        };
      }
      case "note": {
        await scrollForLazyContent(ctx.page, { returnTo: "start" });
        const buf = await screenshotMasked(ctx.page, { fullPage: true, type: "png" });
        const compressed = await compressForVisionMulti(buf);
        const multiImage = compressed.length > 1;
        const resp: VisionResponse = await ctx.callVisionImpl({
          model: ctx.criticModel,
          systemPrompt:
            "You are a careful UI observer. Answer the user's question about the page in 1-3 sentences. Cite only what you can actually see. If the question cannot be answered from what is shown, say so plainly. Do not speculate or invent.",
          userPrompt: multiImage
            ? (ctx.step.goal ?? "") + MULTI_IMAGE_PROMPT_NOTE
            : ctx.step.goal,
          images: compressed.map((c) => ({
            base64: c.base64,
            mediaType: c.mediaType,
          })),
          maxTokens: 512,
        });
        spentUsd = resp.costUsd;
        const note = resp.text.trim();
        if (note === "") throw new Error(resp.noAnswer ?? "the vision model returned an empty answer");
        return { ...base, duration_ms: Date.now() - t0, note, cost_usd: spentUsd };
      }
    }
  } catch (caught) {
    if (isGuardStop(caught)) ctx.onGuardStop();
    // The action closed the tab it was in, which is then told with the tabs.
    if (sentBeforeClosing(caught) && isClosed(ctx.page) && ctx.page.context().pages().length > 0) return done();
    const reason = (foundNothing(caught) && (await whyNotFound(ctx))) || caught;
    return failedStep(reason, ctx.step, { index: ctx.index, began: t0, elements: ctx.elements, costUsd: spentUsd });
  }
}

// ─────────────────────────────────────────────────────────────
// Engine open
// ─────────────────────────────────────────────────────────────

interface OpenSessionInput extends OpenConfig {
  _open?: PlaywrightOpenFn;
  _openStagehand?: StagehandOpenFn;
}

async function openSession(
  engine: ActEngine,
  cfg: OpenSessionInput,
): Promise<OpenedPlaywright | OpenedStagehand> {
  if (engine === "stagehand") {
    refuseUnsupported(cfg.browser, { naturalLanguage: true });
    const open = cfg._openStagehand ?? defaultOpenStagehand;
    return open(cfg);
  }
  const open = cfg._open ?? defaultOpenPlaywright;
  return open(cfg);
}

const defaultOpenPlaywright: PlaywrightOpenFn = (cfg) => launchAndOpenPage(cfg);

const defaultOpenStagehand: StagehandOpenFn = async (cfg) => {
  // Loaded here, when a step needs it, since it is optional; and before
  // launching Chromium, so a missing component leaves nothing running.
  const Stagehand = await requireAgentComponent("An `act` step");
  if (cfg.hasInstruction && !process.env.ANTHROPIC_API_KEY) throw new Error(MISSING_API_KEY_MESSAGE);
  const { launchChromiumWithCdp, attachStagehandToCdp, DEFAULT_STAGEHAND_MODEL } = await import(
    "../stagehand-wrapper.js"
  );

  // We launch the browser and open the page with Playwright, then attach
  // Stagehand over CDP. The collectors need a Playwright BrowserContext;
  // Stagehand's own V3Context is not one (it has no `.on()`), which is why
  // letting Stagehand launch the browser failed on every call.
  const { browser, cdpWsUrl } = await launchChromiumWithCdp({
    headless: cfg.headless,
  });
  // The caller only gets `close()` once this returns; any throw from here
  // on (navigation timeout, Stagehand init) must close what we opened, or
  // Chromium outlives the call inside the long-lived MCP server.
  let opened: OpenedPlaywright | undefined;
  try {
    opened = await openPageOnBrowser(browser, cfg);
    const stagehand = await attachStagehandToCdp(
      Stagehand,
      cdpWsUrl,
      // Same model the previous open path hard-coded for Stagehand.
      { modelName: DEFAULT_STAGEHAND_MODEL, apiKey: process.env.ANTHROPIC_API_KEY },
    );
    const playwright = opened;
    let spentUsd = 0;
    return {
      ...playwright,
      // v3's act() is positional `act(instruction, options?)` on the
      // Stagehand instance. We let Stagehand resolve its active page itself;
      // passing our Playwright Page errors with "Failed to resolve V3 Page
      // from Playwright page". Same CDP target underneath either way.
      // The call is checked against the budget and its tokens charged.
      stagehandAct: (instruction: string) =>
        meterStagehandCall(stagehand, DEFAULT_STAGEHAND_MODEL, () => stagehand.act(instruction), (usd) => {
          spentUsd += usd;
        }),
      takeSpendUsd: () => {
        const usd = spentUsd;
        spentUsd = 0;
        return usd;
      },
      close: async () => {
        // Stagehand only holds a CDP session on a browser it did not launch;
        // closing it first, then our context and browser, mirrors the
        // session wrapper's order. Its close talks to the browser too, so it
        // gets the same limit as the browser's own close.
        await waitAtMost(stagehand.close({ force: true }));
        await playwright.close();
      },
    };
  } catch (err) {
    if (opened) await opened.close();
    else await closeNow(browser, markerOf(browser), CLOSE_LIMIT_MS);
    throw err;
  }
};

// ─────────────────────────────────────────────────────────────
// Internals
// ─────────────────────────────────────────────────────────────

function sameOrigin(a: string, b: string): boolean {
  return URL.canParse(a) && URL.canParse(b) && new URL(a).origin === new URL(b).origin;
}

function safePageUrl(page: Page, fallback: string): string {
  try {
    return page.url();
  } catch {
    return fallback;
  }
}
