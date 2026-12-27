/**
 * The time limit of a whole tool call.
 *
 * `timeout_ms` limits each wait for the page: opening it and, in `act`,
 * each step. The rest of a call has limits of its own (10 s for each read
 * of the page, 30 s for a screenshot, 5 s to close the browser), but
 * nothing limited their sum: on a page that keeps a script running, each
 * read waits its full limit in turn, so a call given `timeout_ms: 5000`
 * could take minutes.
 *
 * A call to `see`, `act`, `extract`, `judge`, `compare` or `diagnose` now
 * has a limit for the whole call, the sum of:
 * - the page waits its arguments allow, for each page it opens and, in
 *   `act`, for each step;
 * - for each model request it can make, the time the request may take
 *   within its own limits (`modelRequestAllowanceMs`), so a slow model
 *   answer that would have arrived still does;
 * - `CALL_TIME_MARGIN_MS` for starting and closing the browser, settling
 *   and reading the page, and the screenshots. This is the part the reads
 *   of a page that does not answer used to run past.
 * When the limit passes, the call is stopped the way a cancel stops it (its
 * browser is closed, model requests are aborted, nothing is cached) and the
 * reply says so. The limit starts when the call starts, after any wait for
 * a place in the page-call queue. `run_tests` has a limit of its own for
 * the whole run (core/test-runner/run.ts), which can then still reply with
 * the results so far. Other tools have no limit.
 *
 * A long call replies before this limit and goes on as a job (job-calls.ts).
 * That is about the reply only: the limit still stops the work.
 *
 * A call in a browser session gets `TURN_WAIT_MS` more, to wait for the
 * session's earlier calls. When it is stopped, the browser stays open.
 *
 * A call stopped by its limit or by the client is waited for at most
 * `STOPPED_WORK_WAIT_MS`; work still running then (a model request the
 * cancel cannot reach) is left to end in the background.
 */

import {
  CallCancelledError,
  settlesWithin,
  STOPPED_WORK_WAIT_MS,
} from "../core/call-scope.js";
import { LLM_MAX_RETRIES, llmTimeoutMs } from "../core/llm.js";
import { whoJudges } from "../core/judgement/request.js";
import { FIND_WAIT_MS } from "../core/refs/target.js";
import { TURN_WAIT_MS } from "../core/session/turns.js";
import { stepTypesOf } from "./arg-check.js";
import { boundedNumber, TIMEOUT_MS, WAIT_MS } from "./bounded-args.js";
import { isFollowUp } from "./judgement-reply.js";
import type { ToolCallContext } from "./registry.js";
import { stepShape as actStepShape } from "./tools/act.js";
import { sideOpensPage } from "./tools/compare.js";
import { opensPage as judgeOpensPage } from "./tools/judge.js";

/**
 * What a call gets besides its page waits and model requests: starting and
 * closing the browser, settling and reading the page, and the screenshots.
 */
export const CALL_TIME_MARGIN_MS = 120_000;

/**
 * The wait between two attempts of a model request that the limit allows
 * for. The client waits at most 8 s between attempts on its own, and the
 * client Stagehand uses 2 s, then 4 s. A longer wait asked for by the
 * model service follows a quick error reply, which leaves that attempt's
 * time unused.
 */
export const RETRY_WAIT_ALLOWANCE_MS = 8_000;

/**
 * Model requests one Stagehand `act` step can make: one for the action,
 * one more for an action Stagehand does in two steps, and one more for
 * each of those two when it fails and Stagehand reads the page again.
 */
export const STAGEHAND_ACT_REQUESTS = 4;

/** Model requests Stagehand's extract makes: the data, then whether it is complete. */
export const STAGEHAND_EXTRACT_REQUESTS = 2;

/** The page wait a tool uses when `timeout_ms` is not given. */
const DEFAULT_PAGE_WAIT_MS = 30_000;

/** The longest delay `setTimeout` keeps; a longer one fires at once. Only the model timeout can lead past it. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** The `wait_for` values that are a load state rather than a CSS selector. */
const LOAD_STATES = new Set(["load", "domcontentloaded", "networkidle"]);

/**
 * The `act` step types that use their own `timeout_ms`, as the step schema
 * names them; `act` drops it on any other step. Null would mean every type.
 */
const OWN_TIMEOUT_STEPS = stepTypesOf(actStepShape.properties.timeout_ms);

/**
 * How long one model request may take within its own limits: every
 * attempt up to the request timeout (`PIXELCHECK_LLM_TIMEOUT_MS`, default
 * 120 s), and the waits between them. Stagehand's own requests are given
 * the same: they have no timeout of their own, and the client they use
 * also retries twice.
 */
export function modelRequestAllowanceMs(): number {
  return llmTimeoutMs() * (LLM_MAX_RETRIES + 1) + LLM_MAX_RETRIES * RETRY_WAIT_ALLOWANCE_MS;
}

/** The limit of one call, in milliseconds. */
export interface CallTimeLimit {
  /** The page waits the call's `timeout_ms` (and its steps) allow. */
  pageWaitMs: number;
  /** How many model requests the call can make. */
  modelRequests: number;
  /** `modelRequestAllowanceMs()` when the limit was set. */
  modelRequestMs: number;
  /** `CALL_TIME_MARGIN_MS`, and in a session the wait for its turn. */
  marginMs: number;
  /** The browser session the call works in. */
  session?: string;
  /** `pageWaitMs + modelRequests * modelRequestMs + marginMs`. */
  totalMs: number;
}

/** What a call to a tool waits for: the page and the model. */
interface CallParts {
  pageWaitMs: number;
  modelRequests: number;
}

/** One page wait as the tools use it: within the accepted range, or `fallback` when `value` is no number. */
function pageWaitMs(value: unknown, fallback: number): number {
  return (typeof value === "number" ? boundedNumber(value, TIMEOUT_MS) : undefined) ?? fallback;
}

/**
 * The waits of opening one page: loading it, and then, when `wait_for` is
 * a CSS selector, waiting for that element, each up to `wait`.
 */
function openWaitMs(waitFor: unknown, wait: number): number {
  const selector = typeof waitFor === "string" && waitFor.length > 0 && !LOAD_STATES.has(waitFor);
  return selector ? 2 * wait : wait;
}

function hasText(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

/** `requests` when a model does the judging, 0 when the caller does. */
function ifModelJudges(args: Record<string, unknown>, requests: number): number {
  return whoJudges(args.judge_by) === "model" ? requests : 0;
}

/** How many elements a step looks for by role and name before it begins. */
function finds(step: { find?: unknown; from?: unknown; to?: unknown }): number {
  const by = (given: unknown): boolean => typeof given === "object" && given !== null && "find" in given && Boolean(given.find);
  return [step, step.from, step.to].filter(by).length;
}

/** What one `act` step may wait for, and the model requests it can make. */
function actStepParts(step: unknown, callWait: number): CallParts {
  if (step === null || typeof step !== "object") return { pageWaitMs: callWait, modelRequests: 0 };
  const s = step as { type?: unknown; ms?: unknown; timeout_ms?: unknown; wait_for?: unknown; find?: unknown; from?: unknown; to?: unknown };
  // A step's own timeout_ms counts only where it is used. On any other step
  // it is dropped, and what the step waits for has the call's timeout_ms.
  const ownTimeout = OWN_TIMEOUT_STEPS === null || (typeof s.type === "string" && OWN_TIMEOUT_STEPS.has(s.type));
  const wait = ownTimeout ? pageWaitMs(s.timeout_ms, callWait) : callWait;
  switch (s.type) {
    case "wait":
      return {
        pageWaitMs: (typeof s.ms === "number" ? boundedNumber(s.ms, WAIT_MS) : undefined) ?? callWait,
        modelRequests: 0,
      };
    case "goto":
      return { pageWaitMs: openWaitMs(s.wait_for, wait), modelRequests: 0 };
    case "act":
      return { pageWaitMs: wait, modelRequests: STAGEHAND_ACT_REQUESTS };
    case "note":
      return { pageWaitMs: wait, modelRequests: 1 };
    default:
      return { pageWaitMs: wait + finds(s) * (typeof s.timeout_ms === "number" ? wait : Math.min(wait, FIND_WAIT_MS)), modelRequests: 0 };
  }
}

/** A `compare` side opens a page when it gives a URL and no usable capture. */
function sidePageWaitMs(side: unknown, waitFor: unknown, wait: number): number {
  return sideOpensPage(side) ? openWaitMs(waitFor, wait) : 0;
}

/**
 * The page waits and model requests of a call, for each tool that has a
 * limit. `wait` is the call's page wait (`timeout_ms`, default 30 s).
 */
const CALL_PARTS: Record<string, (args: Record<string, unknown>, wait: number) => CallParts> = {
  // With a goal: one request answers it, one reads the page state.
  see: (args, wait) => ({
    pageWaitMs: openWaitMs(args.wait_for, wait),
    modelRequests: hasText(args.goal) ? ifModelJudges(args, 2) : 0,
  }),
  // A usable capture wins over a URL and opens no page.
  judge: (args, wait) => ({
    pageWaitMs: judgeOpensPage(args) ? openWaitMs(args.wait_for, wait) : 0,
    modelRequests: ifModelJudges(args, 1),
  }),
  // The visual scoring of the page, then the diagnosis.
  diagnose: (args, wait) => ({ pageWaitMs: openWaitMs(args.wait_for, wait), modelRequests: ifModelJudges(args, 2) }),
  extract: (args, wait) => ({
    pageWaitMs: openWaitMs(args.wait_for, wait),
    modelRequests: ifModelJudges(args, STAGEHAND_EXTRACT_REQUESTS),
  }),
  // Two pages. double_blind (the default) judges each side, then compares
  // them; fast only compares.
  compare: (args, wait) => ({
    pageWaitMs: sidePageWaitMs(args.a, args.wait_for, wait) + sidePageWaitMs(args.b, args.wait_for, wait),
    modelRequests: ifModelJudges(args, args.mode === "fast" ? 1 : 3),
  }),
  act: (args, wait) => {
    const parts: CallParts = { pageWaitMs: openWaitMs(args.wait_for, wait), modelRequests: 0 };
    if (Array.isArray(args.steps)) {
      for (const step of args.steps) {
        const stepParts = actStepParts(step, wait);
        parts.pageWaitMs += stepParts.pageWaitMs;
        parts.modelRequests += stepParts.modelRequests;
      }
    }
    return parts;
  },
};

/** The tools that can work in a browser session. */
const SESSION_TOOLS = new Set(["see", "act"]);

/**
 * The limit of a call to `tool` with `args`, or undefined when the tool has
 * none. It is finite whatever the arguments are: the numbers in them count
 * as `boundArgs` passes them to the tool.
 */
export function callTimeLimit(
  tool: { name: string },
  args: Record<string, unknown>,
): CallTimeLimit | undefined {
  const partsOf = Object.hasOwn(CALL_PARTS, tool.name) ? CALL_PARTS[tool.name] : undefined;
  if (!partsOf) return undefined;
  const { pageWaitMs: waits, modelRequests } = isFollowUp(tool.name, args)
    ? { pageWaitMs: 0, modelRequests: 0 }
    : partsOf(args, pageWaitMs(args.timeout_ms, DEFAULT_PAGE_WAIT_MS));
  const modelRequestMs = modelRequestAllowanceMs();
  const session = SESSION_TOOLS.has(tool.name) && typeof args.session === "string" ? args.session : undefined;
  const marginMs = CALL_TIME_MARGIN_MS + (session === undefined ? 0 : TURN_WAIT_MS);
  return {
    pageWaitMs: waits,
    modelRequests,
    modelRequestMs,
    marginMs,
    ...(session === undefined ? {} : { session }),
    totalMs: waits + modelRequests * modelRequestMs + marginMs,
  };
}

function seconds(ms: number): string {
  return String(Number((ms / 1000).toFixed(1)));
}

/** What the limit of `limit` is made of, as one sentence. */
function describeLimit(limit: CallTimeLimit): string {
  const pages = `the page waits its timeout_ms allows (${seconds(limit.pageWaitMs)} s)`;
  const rest =
    limit.session === undefined
      ? `${seconds(limit.marginMs)} s to start and close the browser and read the page`
      : `${seconds(limit.marginMs)} s to wait for the session, start its browser and read the page`;
  if (limit.modelRequests === 0) return `The limit is ${pages} plus ${rest}.`;
  const requests =
    limit.modelRequests === 1 ? "its model request" : `each of its ${limit.modelRequests} model requests`;
  return (
    `The limit is ${pages}, ${seconds(limit.modelRequestMs)} s for ${requests} ` +
    `(${LLM_MAX_RETRIES + 1} attempts of up to PIXELCHECK_LLM_TIMEOUT_MS each), and ${rest}.`
  );
}

/** Why a call was stopped: it ran past its time limit. */
export class CallTimeLimitError extends Error {
  constructor(readonly limit: CallTimeLimit) {
    super(
      `The call did not finish within ${seconds(limit.totalMs)} s, so it was stopped ` +
        (limit.session === undefined
          ? "and its browser closed.\n"
          : "and its session left open. The step it was at may have taken effect: look at the page before you repeat it.\n") +
        `${describeLimit(limit)} ` +
        "A page that keeps running a script can hold a call this long. " +
        "Retry, or pass a larger timeout_ms.",
    );
    this.name = "CallTimeLimitError";
  }
}

/** Resolves when `signal` aborts. */
function whenAborted(signal: AbortSignal): { promise: Promise<"stopped">; dispose: () => void } {
  let onAbort: (() => void) | undefined;
  const promise = new Promise<"stopped">((resolve) => {
    if (signal.aborted) return resolve("stopped");
    onAbort = () => resolve("stopped");
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return {
    promise,
    dispose: () => {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * Run one call under `limit` and the client's cancel. `run` receives the
 * context the call runs with: its signal aborts when the client cancels or
 * the limit passes, and its `deadline` is when the limit passes.
 *
 * Once the signal aborts, the call's work is waited for at most
 * `STOPPED_WORK_WAIT_MS`. A call stopped by its limit then throws
 * `CallTimeLimitError`, whatever the work returned meanwhile (it ran on a
 * closed browser). A call the client cancelled returns what the work
 * returned within that time, or throws `CallCancelledError`.
 */
export async function runWithinCallLimit<T>(
  limit: CallTimeLimit | undefined,
  ctx: ToolCallContext,
  run: (ctx: ToolCallContext) => Promise<T>,
  stoppedWaitMs: number = STOPPED_WORK_WAIT_MS,
): Promise<T> {
  const stop = new AbortController();
  const limited = limit !== undefined;
  const timer = limited
    ? setTimeout(() => stop.abort(new CallTimeLimitError(limit)), Math.min(limit.totalMs, MAX_TIMER_MS))
    : undefined;
  const signal = limited ? AbortSignal.any([ctx.signal, stop.signal]) : ctx.signal;
  const stopped = whenAborted(signal);
  try {
    const work = run({
      ...ctx,
      signal,
      deadline: limited ? performance.now() + limit.totalMs : Number.POSITIVE_INFINITY,
    });
    // Work left to end in the background must not fail unhandled.
    work.catch(() => undefined);
    const first = await Promise.race([
      work.then(
        () => "done" as const,
        () => "done" as const,
      ),
      stopped.promise,
    ]);
    if (first === "stopped") {
      const ended = await settlesWithin(work, stoppedWaitMs);
      if (stop.signal.aborted) throw stop.signal.reason;
      if (!ended) throw new CallCancelledError(ctx.signal.reason);
    }
    return await work;
  } finally {
    clearTimeout(timer);
    stopped.dispose();
  }
}
