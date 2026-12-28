import * as path from "node:path";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { Frame, Page, Response } from "playwright";
import { gotoChecked, throwIfGuardRefused } from "../core/net-guard/navigation.js";
import { beginChainFor } from "../core/net-guard/scope.js";
import { assertModelVisitAllowed } from "../agent/model-visit.js";
import type {
  Step,
  StepResult,
  Persona,
  Scenario,
  ConsoleError,
} from "../core/types.js";
import type { StagehandLike } from "../core/stagehand-wrapper.js";
import type { Recorder } from "../core/recorder.js";
import type { TempInbox } from "../core/email.js";
import { CriticReplyError, runCritic, type CriticResult } from "../core/critic.js";
import { parseAxeTags, expandAxeStandard } from "../core/wcag.js";
import { runComputerUseTask } from "../core/computer-use.js";
import { ComputerUseLimitError } from "../core/computer-use-limit.js";
import { substituteTemplate, substituteTemplateForModel } from "../core/scenario.js";
import { hostIsOpen } from "../core/written-urls.js";
import { secretPattern } from "../core/known-secrets.js";
import { fileNamePart } from "../core/unit-id.js";
import { withRetry } from "../core/retry.js";
import { waitForMessage } from "../core/email.js";
import { diffAgainstBaseline, type DiffResult } from "../core/visual-diff.js";
import { waitForPageStable } from "../core/page-stability.js";
import { giveUpOn, pageAbandoned } from "../core/abandoned-pages.js";
import { BudgetExceededError } from "../core/cost-guard.js";
import { generateMutations, autoDiscoverSelectors } from "../core/instruction-mutator.js";
import {
  stagehandActFailure,
  StagehandActFailedError,
} from "../core/stagehand-act-result.js";
import { ActMaybeAppliedError, clickVerb, provesNothingDone, type ClickVerb } from "../core/act-fallback.js";
import { CallCancelledError, cancelOr } from "../core/call-scope.js";
import { CustomHandlerRefusedError } from "../core/custom-handlers.js";

export interface StepContext {
  page: Page;
  stagehand: StagehandLike;
  recorder: Recorder;
  persona: Persona;
  scenario: Scenario;
  tempInbox?: TempInbox;
  models: { default: string; critic: string; computerUse: string };
  /** Mutable bag for step outputs to be referenced by later steps */
  store: Record<string, unknown>;
  /** Accumulator for critic outputs across the scenario */
  criticResults: CriticResult[];
  /** Accumulator for cost in USD */
  cost: { value: number };
  /** Stripe test secrets for substitution */
  stripeSecrets: Record<string, string>;
  /** Baseline dir for visual regression. If null, no diff. */
  baselineDir?: string;
  /** Diff results accumulator */
  diffResults: DiffResult[];
  /** Whether a `custom` step may load its handler file. Without it the step fails, and the file is not loaded. */
  allowCustomHandlers?: boolean;
}

/**
 * Who wrote a step. A scenario's steps are the caller's own and may use
 * `${env.X}`, `${persona.x}`, `${stripe.x}` and `${store.x}` templates. A
 * step the agent's model wrote may carry words a page put there, so its text
 * is used as written, and a visit it writes is checked and starts no new
 * chain for the network guard.
 */
export type StepOrigin = "scenario" | "model";

export type StepHandlerFn = (
  step: Step,
  ctx: StepContext,
) => Promise<Partial<StepResult>>;

/**
 * Master dispatch — picks the right handler for the step type.
 */
export async function executeStep(
  step: Step,
  ctx: StepContext,
  origin: StepOrigin = "scenario",
): Promise<StepResult> {
  const startedAt = Date.now();
  let result: Partial<StepResult>;
  let retriesUsed = 0;
  const consoleErrors: ConsoleError[] = [];

  const runOnce = async (): Promise<Partial<StepResult>> => {
    const clean = secretsOut(step, ctx, origin);
    try {
      const done = await dispatch(step, ctx, origin);
      return { ...done, error: clean(done.error), output: clean(done.output) };
    } catch (err) {
      if (!(err instanceof Error)) throw clean(err);
      err.message = clean(err.message);
      err.stack = clean(err.stack);
      throw err;
    }
  };

  try {
    // `act` runs its own 4-layer reliability cascade (stagehand → selector
    // hint → instruction mutation → Opus computer-use) which IS its recovery
    // mechanism. Re-running it via the outer retry re-executes the whole
    // expensive cascade — including the Opus CU layer — multiplying spend on
    // every attempt. Cap act at zero outer retries; the cascade handles
    // recovery. Other step types keep step.retry.
    //
    // Uses the canonical core retry (maxRetries = retries, NOT total attempts)
    // so step execution shares one retry contract with the rest of the tool —
    // including its non-retryable guard, which refuses to retry
    // BudgetExceeded/ConsentDeclined (the vendored variant would have burned
    // spend retrying a budget error).
    // The ceiling keeps act at zero even when PIXELCHECK_MAX_RETRIES is set,
    // which otherwise replaces maxRetries for every caller.
    //
    // Steps that act on the page or run user code are not re-run either: a
    // computer_use task, a custom handler and an assert_visual with
    // critical_review (which escalates to a computer_use pass) may have
    // clicked, typed or submitted before failing, and running them again
    // repeats that and pays for the model calls again.
    const noRerun = runsOnce(step);
    const maxRetries = noRerun ? 0 : step.retry;
    result = await withRetry(
      runOnce,
      { maxRetries, backoffMs: 1000, ...(noRerun ? { maxRetriesCeiling: 0 } : {}) },
      `${step.type} step "${step.id}"`,
      {
        onRetry: (_err, retryNumber) => {
          retriesUsed = retryNumber;
        },
      },
    );
    consoleErrors.push(...ctx.recorder.drainConsoleErrors());
  } catch (err) {
    consoleErrors.push(...ctx.recorder.drainConsoleErrors());
    const message = err instanceof Error ? err.message : String(err);
    // Take a failure screenshot for forensics, unless the page is a refused
    // one PixelCheck gave up on: that page stays out of the report.
    const failShot = pageAbandoned(ctx.page)
      ? undefined
      : await ctx.recorder.screenshot(`${step.id}-FAIL`).catch(() => undefined);

    return {
      step_id: step.id,
      step_type: step.type,
      // Code that was not allowed to run is not a step that passed with a warning.
      status: step.critical || err instanceof CustomHandlerRefusedError ? "fail" : "warn",
      duration_ms: Date.now() - startedAt,
      error: message,
      retries_used: retriesUsed,
      screenshot: failShot?.filepath,
      screenshot_sha256: failShot?.sha256,
      console_errors: consoleErrors,
    };
  }

  return {
    step_id: step.id,
    step_type: step.type,
    status: result.status ?? "pass",
    duration_ms: Date.now() - startedAt,
    ...(result.error === undefined ? {} : { error: result.error }),
    output: result.output,
    screenshot: result.screenshot,
    screenshot_sha256: result.screenshot_sha256,
    console_errors: consoleErrors,
    retries_used: retriesUsed,
    execution_method: result.execution_method,
  };
}

async function dispatch(step: Step, ctx: StepContext, origin: StepOrigin): Promise<Partial<StepResult>> {
  switch (step.type) {
    case "visit":
      return await handleVisit(step, ctx, origin);
    case "act":
      return await handleAct(step, ctx, origin);
    case "extract":
      return await handleExtract(step, ctx, origin);
    case "observe":
      return await handleObserve(step, ctx, origin);
    case "wait_for":
      return await handleWaitFor(step, ctx, origin);
    case "assert_visual":
      return await handleAssertVisual(step, ctx, origin);
    case "assert_dom":
      return await handleAssertDom(step, ctx, origin);
    case "assert_a11y":
      return await handleAssertA11y(step, ctx, origin);
    case "check_email":
      return await handleCheckEmail(step, ctx, origin);
    case "screenshot":
      return await handleScreenshot(step, ctx, origin);
    case "computer_use":
      return await handleComputerUse(step, ctx, origin);
    case "custom":
      return await handleCustom(step, ctx, origin);
    default: {
      const _exhaustive: never = step;
      throw new Error(`Unknown step type: ${(_exhaustive as Step).type}`);
    }
  }
}

const tplCtx = (ctx: StepContext) => ({
  persona: ctx.persona as unknown as Record<string, unknown>,
  env: process.env as Record<string, string>,
  stripe: ctx.stripeSecrets,
  store: ctx.store,
});

/** A step's text with its templates filled, or as written for a model-written step. */
function stepText(text: string, ctx: StepContext, origin: StepOrigin): string {
  return origin === "model" ? text : substituteTemplate(text, tplCtx(ctx));
}

/**
 * A step's text for a model: its templates filled, except that each secret
 * (`${env.X}`, a secret `${persona.test_credentials.x}`) is a `%name%`
 * placeholder whose value is in `variables`, for the browser agent to type.
 * A model-written step's text is used as written.
 */
function modelText(
  text: string,
  ctx: StepContext,
  origin: StepOrigin,
): { text: string; variables: Record<string, string> } {
  return origin === "model" ? { text, variables: {} } : substituteTemplateForModel(text, tplCtx(ctx));
}

/**
 * Takes the values of a step's secrets out of what the step says, its error
 * and its output: a browser quotes the text it waited for, and a check quotes
 * the page. In place of each value is its `%name%`, as in `modelText`.
 */
function secretsOut(step: Step, ctx: StepContext, origin: StepOrigin): <T>(said: T) => T {
  const { variables } = modelText(JSON.stringify({ ...step, description: undefined }), ctx, origin);
  const secrets = Object.entries(variables).sort(([, a], [, b]) => b.length - a.length);
  if (secrets.length === 0) return (said) => said;
  const patterns = secrets.map(([name, value]) => [secretPattern([value]), `%${name}%`] as const);
  return (said) => mapTexts(said, (text) => patterns.reduce((left, [pattern, name]) => (pattern ? left.replace(pattern, () => name) : left), text));
}

/** `value` with `change` applied to every text in it. */
function mapTexts<T>(value: T, change: (text: string) => string): T {
  if (typeof value === "string") return change(value) as T;
  if (Array.isArray(value)) return value.map((v) => mapTexts<unknown>(v, change)) as T;
  if (value === null || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapTexts<unknown>(v, change)])) as T;
}

/** `{ variables }` when there are any, to spread into a call's options. */
function withVariables(variables: Record<string, string>): { variables?: Record<string, string> } {
  return Object.keys(variables).length > 0 ? { variables } : {};
}

async function handleVisit(
  step: Extract<Step, { type: "visit" }>,
  ctx: StepContext,
  origin: StepOrigin,
): Promise<Partial<StepResult>> {
  const url = stepText(step.url, ctx, origin);
  if (origin === "model") {
    // The model may have been steered by the page: check the URL, and stay
    // in the chain the run began.
    await assertModelVisitAllowed(url, ctx.scenario.start_url);
  } else {
    // A scenario's visit starts a new chain for the network guard, unless
    // what an earlier step read (a link in a page or an email) chose the
    // host: that is not an address the user wrote.
    const written = substituteTemplate(step.url, { ...tplCtx(ctx), store: undefined });
    if (!hostIsOpen(written)) beginChainFor(ctx.page, url);
  }
  const before = ctx.page.url();
  // Whether the main frame committed a page for this visit: a redirect can
  // land on the very URL the browser was already on, so a same URL does not
  // mean the browser stayed where it was. The page that was open can also
  // reload or change its address by itself meanwhile, which is not this
  // visit's, so a navigation counts only after the final answer to a
  // request this visit made.
  let answered = false;
  let committed = false;
  const mainFrame = typeof ctx.page.mainFrame === "function" ? ctx.page.mainFrame() : undefined;
  const target = withoutHash(url);
  const onResponse = (response: Response): void => {
    if (mainFrame && answersNavigation(response, mainFrame, target)) answered = true;
  };
  const onNavigated = (frame: Frame): void => {
    if (frame === mainFrame && answered) committed = true;
  };
  if (mainFrame) {
    ctx.page.on("response", onResponse);
    ctx.page.on("framenavigated", onNavigated);
  }
  try {
    await gotoChecked(ctx.page, url, {
      waitUntil: step.wait_until,
      timeout: step.timeout ?? 30_000,
    });
  } catch (err) {
    // Also when the navigation failed: it can time out on the page it was
    // redirected to. One that failed before any page was committed (a
    // timeout before the first response) left the browser on the page it
    // was on, which this visit did not open: its own error is the one to
    // report.
    if (origin === "model" && (committed || ctx.page.url() !== before)) await leaveIfRefused(ctx, url);
    throw err;
  } finally {
    if (mainFrame) {
      ctx.page.off("response", onResponse);
      ctx.page.off("framenavigated", onNavigated);
    }
  }
  if (origin === "model") await leaveIfRefused(ctx, url);
  await ctx.page.waitForTimeout(800);
  await throwIfGuardRefused(ctx.page);
  return { status: "pass", output: { url } };
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Whether `response` is the final answer to a navigation of `frame` whose
 * first request was for `target`: a redirect's answer is not, since the
 * page comes after it.
 */
function answersNavigation(response: Response, frame: Frame, target: string): boolean {
  // It runs inside the page's event emitter, so it never throws (a service
  // worker's request, for one, has no frame).
  try {
    if (REDIRECT_STATUSES.has(response.status())) return false;
    const request = response.request();
    if (!request.isNavigationRequest() || request.frame() !== frame) return false;
    let first = request;
    for (let from = first.redirectedFrom(); from; from = from.redirectedFrom()) first = from;
    return withoutHash(first.url()) === target;
  } catch {
    return false;
  }
}

/** `url` in the form the browser requests it: normalized, without its fragment. */
function withoutHash(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.href;
  } catch {
    return url;
  }
}

/**
 * A redirect can land a model-written visit somewhere the URL check
 * refuses. Behind the network guard its proxy judged every hop; in a run
 * without it (`--no-guard`, or a proxy the guard cannot use) there is no
 * proxy, so check where the navigation ended, and leave a refused page at
 * once. This is the only check there: a page can still send the browser
 * elsewhere after it, with a meta refresh or a script.
 */
async function leaveIfRefused(ctx: StepContext, url: string): Promise<void> {
  const landed = ctx.page.url();
  // about:blank or the browser's error page is not a place on the network.
  if (landed === url || !/^https?:/i.test(landed)) return;
  try {
    await assertModelVisitAllowed(landed, ctx.scenario.start_url);
  } catch (err) {
    if (!(await leavePage(ctx.page)) && err instanceof Error) {
      err.message +=
        "\nPixelCheck could not leave that page, so it closed it to keep the page out of the report; the rest of this unit cannot run.";
    }
    throw err;
  }
}

/** How long leaving a refused page may take before the page is closed instead. */
const LEAVE_TIMEOUT_MS = 5_000;

/**
 * Leave a refused page for about:blank. When that fails (the page does not
 * answer, or holds the navigation), close the page: the failure screenshot
 * and the next round's snapshot would otherwise read the refused page.
 * Closing can hang as well, so it is given the same time, and the page is
 * marked given up on before it starts. Returns whether the page was left.
 */
async function leavePage(page: Page): Promise<boolean> {
  try {
    await page.goto("about:blank", { timeout: LEAVE_TIMEOUT_MS });
    return true;
  } catch {
    giveUpOn(page);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      page.close().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, LEAVE_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
    return false;
  }
}

/**
 * An `act` step: the instruction goes to Stagehand, and when that fails
 * without having done anything, to other ways of doing the same.
 *
 * Layer 1: Page stability gate (waitForPageStable)
 * Layer 2: Primary — Stagehand semantic action
 * Layer 3a: Selector Hint — click the author's `selector_hint`, when a click
 *           is all the instruction asks for
 * Layer 3b: Instruction Mutation — rephrase/decompose/specify the instruction
 * Layer 3c: Auto Selector — click an element Stagehand names a click for
 * Layer 4: Computer Use — autonomous pixel-level fallback (Sonnet for default,
 *          Opus for critical_review steps)
 *
 * A layer runs only when the one before it did nothing to the page
 * (`provesNothingDone`). After any other failure the step ends there, with
 * `ActMaybeAppliedError`: the action may have happened, and doing it again
 * could send a form twice. The execution_method field in the result tracks
 * which layer ultimately succeeded.
 */
async function handleAct(
  step: Extract<Step, { type: "act" }>,
  ctx: StepContext,
  origin: StepOrigin,
): Promise<Partial<StepResult>> {
  // Every layer that can type gets the secrets' values in `variables`; the
  // instruction every layer sends a model holds only their placeholders.
  const { text: instruction, variables } = modelText(step.instruction, ctx, origin);

  // ── Layer 1: Page Stability Gate ─────────────────────────────────
  await waitForPageStable(ctx.page, { timeout: 6000 });

  // ── Layer 2: Stagehand Semantic Action (primary) ─────────────────
  let primaryError: unknown;
  try {
    const result = await ctx.stagehand.act({ action: instruction, ...withVariables(variables) });
    const notPerformed = stagehandActFailure(result);
    if (notPerformed) return actNotPerformed(step, notPerformed);
    return { status: "pass", output: result, execution_method: "stagehand" };
  } catch (err) {
    primaryError = goOnAfter(err);
  }

  // ── Layer 3a: Selector Hint (direct Playwright) ──────────────
  const verb = clickVerb(instruction);
  const hint = step.selector_hint && stepText(step.selector_hint, ctx, origin);
  if (hint && verb && (await clickOn(ctx.page, hint, verb, 5000))) {
    return {
      status: "pass",
      output: { method: "selector_hint", selector: hint },
      execution_method: "selector_hint",
    };
  }

  // ── Layer 3b: Instruction Mutation (LLM rewrite + local mutations) ──
  const rewritten = await tryRewritten(step, instruction, variables, ctx);
  if (rewritten) return rewritten;

  // ── Layer 3c: Auto Selector Discovery (observe → click) ─────
  for (const selector of await autoDiscoverSelectors(instruction, ctx.stagehand)) {
    if (await clickOn(ctx.page, selector, "click", 3000)) {
      return {
        status: "pass",
        output: { method: "auto_selector", selector, original: instruction },
        execution_method: "selector_hint",
      };
    }
  }

  // ── Layer 4: Computer Use (autonomous fallback) ──────────────
  // Default to computer_use for act steps unless explicitly set to "skip" or "fail"
  const effectiveFallback = step.fallback ?? "computer_use";
  const reason = primaryError instanceof Error ? primaryError.message : String(primaryError);
  if (effectiveFallback === "computer_use") {
    // Use lightweight Sonnet mode for non-critical steps (3 iterations),
    // full Opus mode for critical_review steps (8 iterations).
    const isCritical = step.critical || step.critical_review;
    const cu = await computerUseCounted(
      {
        page: ctx.page,
        task: instruction,
        model: isCritical ? ctx.models.computerUse : ctx.models.default,
        maxIterations: isCritical ? 8 : 3,
        ...withVariables(variables),
      },
      ctx,
    );
    // A task that used all its turns did not finish: the step is not a
    // pass. No further layer runs, since the page may be part-way through.
    const { reachedLimit, ...cuOutput } = cu;
    if (reachedLimit) throw new ComputerUseLimitError(instruction, cu.iterations);
    return {
      status: "pass",
      output: {
        method: "computer_use",
        primary_error: reason,
        ...cuOutput,
      },
      execution_method: "computer_use",
    };
  }

  // ── Layer 4 (skip mode): skip step if configured ─────────────
  if (effectiveFallback === "skip") {
    return { status: "skip", output: { skipped: true, reason } };
  }

  // All layers exhausted — propagate the original error
  throw primaryError;
}

/** Errors that end an `act` step as they are, whatever their text says. */
const ENDS_THE_STEP = [
  // Stagehand's own report that it could not perform the action, some of
  // which may have run; see `actNotPerformed`.
  StagehandActFailedError,
  ActMaybeAppliedError,
  // The run is out of money, and no other route should try the action.
  BudgetExceededError,
  CallCancelledError,
];

/**
 * Decide what a failed attempt at the action means for the rest of the
 * step. Returns the error when it proves nothing was done, so the next
 * layer may try. Otherwise throws, which ends the step, and unless the
 * error says it all, says that the action may already have happened.
 * `fallback: skip` does not turn that into a skipped step, which would say
 * that nothing was done.
 */
function goOnAfter(caught: unknown): unknown {
  const err = cancelOr(caught);
  if (ENDS_THE_STEP.some((type) => err instanceof type)) throw err;
  if (!provesNothingDone(err)) throw new ActMaybeAppliedError(err);
  return err;
}

/**
 * Layer 3b: give Stagehand the instruction in other words. Returns the
 * step's result, or undefined when none of the rewrites did anything.
 */
async function tryRewritten(
  step: Extract<Step, { type: "act" }>,
  instruction: string,
  variables: Record<string, string>,
  ctx: StepContext,
): Promise<Partial<StepResult> | undefined> {
  // Writing them touches nothing on the page, so a failure here is no obstacle.
  const mutations = await generateMutations(instruction, ctx.page, ctx.cost).catch(() => []);
  const placeholders = Object.keys(variables)
    .map((name) => `%${name}%`)
    .filter((token) => instruction.includes(token));

  for (const { type, instructions } of mutations) {
    // The parts of a split instruction are done in order, and only all of
    // them together are the step. Any other rewrite is the whole step again.
    const attempts = type === "decompose" ? [instructions] : instructions.map((one) => [one]);
    for (const parts of attempts) {
      // A rewrite that lost a secret's `%name%` placeholder would have
      // Stagehand type something else in its place, and pass; it is not
      // tried. Nor is a split instruction with a part that has none.
      if (parts.some((part) => placeholders.some((token) => !part.includes(token)))) continue;
      let done = 0;
      let result: unknown;
      try {
        for (const part of parts) {
          // Re-gate stability before each attempt
          await waitForPageStable(ctx.page, { timeout: 3000, skipNetwork: true });
          result = await ctx.stagehand.act({ action: part, ...withVariables(variables) });
          const notPerformed = stagehandActFailure(result);
          if (notPerformed) {
            // The parts before this one did act, so the step cannot be skipped.
            if (done > 0) throw new ActMaybeAppliedError(notPerformed);
            return actNotPerformed(step, notPerformed);
          }
          done++;
        }
      } catch (err) {
        goOnAfter(err);
        // This part did nothing, but the ones before it did.
        if (done > 0) throw new ActMaybeAppliedError(err);
        continue;
      }
      return {
        status: "pass",
        output: {
          method: "instruction_mutation",
          mutation_type: type,
          original: instruction,
          mutated: parts.join(", then "),
          result,
        },
        execution_method: "instruction_mutation",
      };
    }
  }
  return undefined;
}

/**
 * Layers 3a and 3c: do the instruction by one click on `selector`. Returns
 * false when that element cannot be clicked, or a click on it is not what
 * `verb` asks for; nothing was done to the page then. Once the click has
 * been sent, a failure is `ActMaybeAppliedError`.
 */
async function clickOn(page: Page, selector: string, verb: ClickVerb, visibleTimeout: number): Promise<boolean> {
  const el = page.locator(selector).first();
  // "Check the box": a click would uncheck one that is checked, and
  // `check()` refuses an element that is no checkbox.
  const press = (opts?: { trial: true }): Promise<void> => (verb === "check" ? el.check(opts) : el.click(opts));
  try {
    await el.waitFor({ state: "visible", timeout: visibleTimeout });
    // A click on a list opens it and chooses nothing.
    if (verb === "choose" && (await el.evaluate((node) => node.nodeName)) === "SELECT") return false;
    // All that Playwright checks before a click, without the click.
    await press({ trial: true });
  } catch {
    return false;
  }
  try {
    await press();
  } catch (err) {
    goOnAfter(err);
    return false;
  }
  // Brief settle. The click may have closed the page, which undoes nothing.
  await page.waitForTimeout(300).catch(() => undefined);
  return true;
}

/**
 * Stagehand ran and reported that it could not perform the action
 * (`success: false`). The step is not a pass, and no fallback layer runs:
 * some of the reported actions may already have happened (a click, a
 * submitted form), so performing the action again by another route is not
 * safe. A step whose author chose `fallback: skip` is skipped, which repeats
 * nothing; otherwise the error goes to `executeStep`, which records `fail` for
 * a critical step and `warn` for any other, with a failure screenshot.
 */
function actNotPerformed(
  step: Extract<Step, { type: "act" }>,
  explanation: string,
): Partial<StepResult> {
  if (step.fallback === "skip") {
    return { status: "skip", output: { skipped: true, reason: explanation } };
  }
  throw new StagehandActFailedError(explanation);
}

async function handleExtract(
  step: Extract<Step, { type: "extract" }>,
  ctx: StepContext,
  origin: StepOrigin,
): Promise<Partial<StepResult>> {
  // Layer 1: Stability gate
  await waitForPageStable(ctx.page, { timeout: 5000 });

  // Extract cannot type, so the model is sent only the placeholders.
  const instruction = modelText(step.instruction, ctx, origin).text;
  const data = await ctx.stagehand.extract({
    instruction,
    schema: step.schema,
  });
  if (step.store_as) {
    ctx.store[step.store_as] = data;
  }
  return { status: "pass", output: data };
}

async function handleObserve(
  step: Extract<Step, { type: "observe" }>,
  ctx: StepContext,
  origin: StepOrigin,
): Promise<Partial<StepResult>> {
  // Layer 1: Stability gate
  await waitForPageStable(ctx.page, { timeout: 5000 });

  // Observe only suggests actions, so the model is sent only the placeholders.
  const instruction = modelText(step.instruction, ctx, origin).text;
  const observations = await ctx.stagehand.observe({ instruction });
  if (step.store_as) {
    ctx.store[step.store_as] = observations;
  }
  return { status: "pass", output: observations };
}

async function handleWaitFor(
  step: Extract<Step, { type: "wait_for" }>,
  ctx: StepContext,
  origin: StepOrigin,
): Promise<Partial<StepResult>> {
  const timeout = step.timeout ?? 15_000;
  if (step.selector) {
    await ctx.page.locator(stepText(step.selector, ctx, origin)).first().waitFor({ timeout });
  } else if (step.text) {
    await ctx.page
      .getByText(stepText(step.text, ctx, origin), { exact: false })
      .first()
      .waitFor({ timeout });
  } else if (step.ms) {
    await ctx.page.waitForTimeout(step.ms);
  } else {
    throw new Error("wait_for step requires selector, text, or ms");
  }
  return { status: "pass" };
}

async function handleAssertVisual(
  step: Extract<Step, { type: "assert_visual" }>,
  ctx: StepContext,
  origin: StepOrigin,
): Promise<Partial<StepResult>> {
  // Capture viewport-segmented screenshots for vision analysis. This avoids
  // the OCR hallucination caused by compressing a 6MB+ full-page screenshot
  // down to fit Anthropic's 1568px / 5MB limit.
  //
  // The recorder also produces a downscaled full-page thumbnail which we
  // pass FIRST so the model has macro context (where things are roughly)
  // before drilling into the high-res segments (exact text).
  const captured = await ctx.recorder.screenshotSegments(step.id);
  const diff = await maybeDiff(captured.full.filepath, step.id, ctx);
  // A review types nothing, so the critic and the re-review are sent only
  // the placeholders.
  const instruction = modelText(step.instruction, ctx, origin).text;

  // Send: thumbnail (macro) + N segments (micro)
  const imageBuffers = [captured.thumbnail, ...captured.segments];

  let critic: Awaited<ReturnType<typeof runCritic>>;
  try {
    critic = await runCritic({
      model: ctx.models.critic,
      persona: ctx.persona,
      scenario: ctx.scenario,
      instruction,
      // A step the agent's model wrote is scored like the rest of its run.
      dimensions: origin === "scenario" && step.dimensions?.length ? step.dimensions.map((d) => modelText(d, ctx, origin).text) : ctx.scenario.scoring_dimensions,
      imageBuffers,
      stepId: step.id,
    });
  } catch (err) {
    // An unreadable reply was still paid for; the step then reports the error.
    if (err instanceof CriticReplyError) ctx.cost.value += err.costUsd;
    throw err;
  }
  ctx.cost.value += critic.costUsd;
  if (critic.scores.length === 0 && critic.issues.length === 0 && critic.verdict?.passed !== true) {
    throw new Error("The model's reply holds no score and no issue, so it did not judge the page. Run the step again.");
  }
  ctx.criticResults.push(critic);

  // If critical_review is set and the critic has any high/critical issues
  // OR any score < 8, escalate to Computer Use second pass.
  let escalated = false;
  if (
    step.critical_review &&
    (critic.issues.some((i) => i.severity === "critical" || i.severity === "high") ||
      critic.scores.some((s) => s.score < 8))
  ) {
    escalated = true;
    await computerUseCounted(
      {
        page: ctx.page,
        task: `Re-review the current page with extra scrutiny. Original concern: ${instruction}. Look for issues a DOM-based check might miss: overlap, truncation, contrast, font sizing, hidden but rendered elements, broken images, layout breakage at this viewport.`,
        model: ctx.models.computerUse,
        maxIterations: 8,
      },
      ctx,
    );
  }

  // Determine pass/warn/fail
  const hasCriticalIssue = critic.issues.some((i) => i.severity === "critical");
  const hasHighIssue = critic.issues.some((i) => i.severity === "high");
  const minScore = critic.scores.length
    ? Math.min(...critic.scores.map((s) => s.score))
    : 10;

  let status: StepResult["status"] = "pass";
  if (hasCriticalIssue || minScore < 4) status = "fail";
  // Good scores do not turn a "does not pass" into a pass.
  else if (hasHighIssue || minScore < 7 || critic.verdict?.passed === false) status = "warn";

  return {
    status,
    output: {
      scores: critic.scores,
      issues: critic.issues,
      escalated_to_computer_use: escalated,
      diff,
    },
    screenshot: captured.full.filepath,
    screenshot_sha256: captured.full.sha256,
  };
}

async function handleAssertDom(
  step: Extract<Step, { type: "assert_dom" }>,
  ctx: StepContext,
  origin: StepOrigin,
): Promise<Partial<StepResult>> {
  const words = step.expected?.text_contains;
  const filled = {
    ...step,
    selector: stepText(step.selector, ctx, origin),
    expected: { ...step.expected, text_contains: words && stepText(words, ctx, origin) },
  };
  const deadline = step.timeout === undefined ? undefined : Date.now() + step.timeout;
  for (;;) {
    const left = deadline === undefined ? undefined : Math.max(0, deadline - Date.now());
    const failures = await domFailures(filled, ctx.page).catch((err: unknown) => {
      // A new page is on its way, and the check has time to see it.
      if (left && /context was destroyed|navigat/i.test(String(err))) return ["the page was being replaced"];
      throw err;
    });
    if (failures.length === 0) return { status: "pass" };
    if (!left) throw new Error(`assert_dom failed: ${failures.join("; ")}${deadline === undefined ? "" : ` (waited ${step.timeout} ms)`}`);
    await ctx.page.waitForTimeout(Math.min(100, left));
  }
}

/** What the page does not have of all that the step expects. */
async function domFailures(step: Extract<Step, { type: "assert_dom" }>, page: Page): Promise<string[]> {
  const locator = page.locator(step.selector);
  const expected = step.expected ?? {};
  const failures: string[] = [];

  // textContent() waits for an element that is not there yet, so a check that
  // looks again itself asks for the text only once the element is there. The
  // two others do not wait, and throw for a selector the browser cannot read.
  const readText = async () => {
    if (step.timeout === undefined) return locator.first().textContent();
    return (await locator.count()) > 0 ? locator.first().textContent({ timeout: 1_000 }) : null;
  };
  const isVisible = expected.visible === undefined ? undefined : await locator.first().isVisible();
  const text = expected.text_contains === undefined ? undefined : await readText().catch(() => null);
  const count = await locator.count();
  if (count === 0 && expected.count === undefined && expected.visible !== false) {
    failures.push(`nothing on the page matches ${JSON.stringify(step.selector)}`);
  } else {
    if (isVisible !== expected.visible) failures.push(`expected visible=${expected.visible}, got ${isVisible}`);
    if (expected.text_contains !== undefined && !(text ?? "").includes(expected.text_contains)) {
      failures.push(`expected text to contain "${expected.text_contains}", got "${(text ?? "").slice(0, 80)}"`);
    }
    if (expected.count !== undefined && count !== expected.count) failures.push(`expected count ${expected.count}, got ${count}`);
  }
  return failures;
}

/**
 * handleAssertA11y — axe-core WCAG accessibility audit.
 *
 * Injects axe-core into the page, runs analysis against the specified
 * WCAG standard, and converts violations to the auditor's Issue format.
 *
 * Complements the Vision Critic:
 *   - axe-core catches WCAG rule violations (ARIA, contrast, labels, etc.)
 *   - Vision Critic catches visual accessibility issues (layout, readability)
 */
/** The code that puts axe-core into a page that does not have it yet, read once. */
let axeCoreCode: string | undefined;
function axeCore(): string {
  axeCoreCode ??= `if (typeof window.axe === "undefined") {\n${fs.readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8")}\n}\nvoid 0;`;
  return axeCoreCode;
}

async function handleAssertA11y(
  step: Extract<Step, { type: "assert_a11y" }>,
  ctx: StepContext,
  origin: StepOrigin,
): Promise<Partial<StepResult>> {
  // Layer 1: Stability gate — ensure page is fully rendered before analysis
  await waitForPageStable(ctx.page, { timeout: 5000 });

  const standard = step.standard ?? "wcag2aa";
  const exclude = (step.exclude ?? []).map((selector) => stepText(selector, ctx, origin));
  const impactFilter = step.impact_filter;

  let axeResults: {
    violations: Array<{
      id: string;
      impact: "critical" | "serious" | "moderate" | "minor";
      description: string;
      help: string;
      helpUrl: string;
      tags: string[];
      nodes: Array<{ html: string; target: string[]; failureSummary: string }>;
    }>;
    passes: Array<{ id: string }>;
    incomplete: Array<{ id: string; impact: string }>;
  };

  try {
    // Not with a script tag: a page whose content security policy names the
    // scripts it allows, as many production sites do, refuses that one.
    await ctx.page.evaluate(axeCore());

    // Run axe analysis.
    //
    // axe `runOnly: ["wcag2aa"]` is EXACT match — only rules tagged
    // wcag2aa run, NOT A-level rules. The handler previously passed
    // `[standard]` which silently missed Level A violations
    // (image-alt / label / button-name etc). Now we expand via
    // expandAxeStandard so e.g. wcag2aa → ["wcag2a", "wcag2aa"] and
    // wcag22aa → A+AA across 2.0/2.1/2.2. See ADR-030.
    const axeTags = expandAxeStandard(standard);
    axeResults = await ctx.page.evaluate(
      (runOpts) => {
        const axe = (window as any).axe;
        if (!axe) throw new Error("axe-core not available after injection");

        return axe.run(runOpts.exclude.length > 0 ? { exclude: runOpts.exclude } : document, {
          runOnly: { type: "tag", values: runOpts.tags },
          resultTypes: ["violations", "passes", "incomplete"],
        });
      },
      { tags: axeTags, exclude },
    );
  } catch (err) {
    // axe-core injection or execution failed — return diagnostic, don't crash
    const message = err instanceof Error ? err.message : String(err);
    return {
      status: step.critical ? "fail" : "warn",
      output: {
        error: `axe-core failed: ${message}`,
        standard,
        total_violations: 0,
        by_impact: { critical: 0, serious: 0, moderate: 0, minor: 0 },
        passes: 0,
        incomplete: 0,
        violations: [],
      },
    };
  }

  // Validate result shape
  if (!axeResults || !Array.isArray(axeResults.violations)) {
    return {
      status: "warn",
      output: { error: "axe-core returned invalid result shape", standard },
    };
  }

  // Filter by impact level if specified
  let violations = axeResults.violations;
  if (impactFilter && impactFilter.length > 0) {
    const filterSet = new Set(impactFilter);
    violations = violations.filter((v) => filterSet.has(v.impact));
  }

  // Count by severity
  const criticalCount = violations.filter((v) => v.impact === "critical").length;
  const seriousCount = violations.filter((v) => v.impact === "serious").length;
  const moderateCount = violations.filter((v) => v.impact === "moderate").length;
  const minorCount = violations.filter((v) => v.impact === "minor").length;

  // Convert to our Issue format. Each violation gets WCAG attribution
  // (level + dotted criterion id) extracted from its axe tags so
  // downstream reporters can group by WCAG level / principle / SC for
  // ADA / EAA compliance reporting (ADR-024).
  const issues = violations.map((v) => {
    const severity: "critical" | "high" | "medium" | "low" =
      v.impact === "critical"
        ? "critical"
        : v.impact === "serious"
          ? "high"
          : v.impact === "moderate"
            ? "medium"
            : "low";

    const wcagTags = v.tags.filter(
      (t) => t.startsWith("wcag") || t.startsWith("best-practice"),
    );
    const instances = v.nodes.length;
    const sampleTargets = v.nodes
      .slice(0, 3)
      .map((n) => n.target.join(" > "))
      .join("; ");

    const wcag = parseAxeTags(v.tags);

    return {
      severity,
      dimension: "accessibility" as const,
      step_id: step.id,
      description: `[${v.id}] ${v.description} (${instances} instance${instances > 1 ? "s" : ""}: ${sampleTargets})`,
      recommendation: `${v.help}. ${wcagTags.length > 0 ? `WCAG: ${wcagTags.join(", ")}. ` : ""}Reference: ${v.helpUrl}`,
      wcag_level: wcag.level,
      wcag_criterion: wcag.criterion?.id,
    };
  });

  // Compute accessibility score: weighted penalty formula
  const a11yScore = Math.max(
    0,
    10 - criticalCount * 2 - seriousCount * 1 - moderateCount * 0.5 - minorCount * 0.25,
  );

  // Push to critic results accumulator (consistent shape with runCritic output)
  const a11yScores = [
    {
      dimension: "accessibility",
      score: a11yScore,
      justification: `axe-core: ${criticalCount} critical, ${seriousCount} serious, ${moderateCount} moderate, ${minorCount} minor`,
    },
  ];
  ctx.criticResults.push({
    verdict: { scores: a11yScores, issues: [] },
    scores: a11yScores,
    issues,
    costUsd: 0,
    raw: { text: "", inputTokens: 0, outputTokens: 0, costUsd: 0 },
  });

  // Determine status
  const maxViolations = step.max_violations ?? 0;
  let status: StepResult["status"] = "pass";
  if (criticalCount > 0) {
    status = "fail";
  } else if (seriousCount > 0 || violations.length > maxViolations) {
    status = "warn";
  }

  return {
    status,
    output: {
      standard,
      total_violations: violations.length,
      by_impact: { critical: criticalCount, serious: seriousCount, moderate: moderateCount, minor: minorCount },
      passes: axeResults.passes.length,
      incomplete: axeResults.incomplete.length,
      a11y_score: a11yScore,
      violations: violations.map((v) => ({
        id: v.id,
        impact: v.impact,
        description: v.description,
        instances: v.nodes.length,
        help_url: v.helpUrl,
      })),
    },
  };
}

async function handleCheckEmail(
  step: Extract<Step, { type: "check_email" }>,
  ctx: StepContext,
  origin: StepOrigin,
): Promise<Partial<StepResult>> {
  if (!ctx.tempInbox) {
    throw new Error("check_email step requires a temp inbox to be initialized in the scenario.");
  }
  const subjectMatch = step.expected_subject_contains
    ? stepText(step.expected_subject_contains, ctx, origin)
    : undefined;
  const bodyMatch = step.expected_body_contains
    ? stepText(step.expected_body_contains, ctx, origin)
    : undefined;

  const message = await waitForMessage(
    ctx.tempInbox,
    (m) => {
      if (subjectMatch && !m.subject.toLowerCase().includes(subjectMatch.toLowerCase())) {
        return false;
      }
      if (bodyMatch) {
        const body = (m.text ?? "") + (m.html?.join(" ") ?? "");
        if (!body.toLowerCase().includes(bodyMatch.toLowerCase())) return false;
      }
      return true;
    },
    step.wait_seconds * 1000,
  );

  if (!message) {
    throw new Error(
      `Email did not arrive within ${step.wait_seconds}s (subject contains: "${step.expected_subject_contains ?? "*"}")`,
    );
  }
  return {
    status: "pass",
    output: {
      from: message.from,
      subject: message.subject,
      received: message.receivedAt,
    },
  };
}

async function handleScreenshot(
  step: Extract<Step, { type: "screenshot" }>,
  ctx: StepContext,
  origin: StepOrigin,
): Promise<Partial<StepResult>> {
  // The label names the file, so a secret in it stays a placeholder.
  const shot = await ctx.recorder.screenshot(modelText(step.label ?? step.id, ctx, origin).text, step.full_page);
  const diff = await maybeDiff(shot.filepath, step.id, ctx);
  return {
    status: diff?.regression ? "warn" : "pass",
    screenshot: shot.filepath,
    screenshot_sha256: shot.sha256,
    output: diff ? { diff } : undefined,
  };
}

/**
 * If a baseline directory is configured, compare the current screenshot
 * against the baseline for this (persona, scenario, step) and return a
 * DiffResult. Bootstraps the baseline on first run.
 */
async function maybeDiff(
  currentPath: string,
  stepId: string,
  ctx: StepContext,
): Promise<DiffResult | undefined> {
  if (!ctx.baselineDir) return undefined;

  const fileName = path.basename(currentPath);
  const baselineKey = fileNamePart(`${ctx.persona.id}__${ctx.scenario.id}__${stepId}`) + ".png";
  const baselinePath = path.join(ctx.baselineDir, baselineKey);
  const diffOutput = path.join(
    path.dirname(currentPath),
    fileName.replace(/\.png$/, ".diff.png"),
  );

  try {
    const result = await diffAgainstBaseline({
      current: currentPath,
      baseline: baselinePath,
      diffOutput,
      thresholdPixels: 100,
    });
    ctx.diffResults.push(result);
    return result;
  } catch (err) {
    return {
      computed: false,
      regression: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Steps the outer retry does not re-run. A failed attempt may have acted on
 * the page: `act` (its own fallback cascade is its recovery), `computer_use`,
 * `custom`, and `assert_visual` with `critical_review`. Or it has already
 * looked again and again for as long as it was given: `assert_dom` with a
 * `timeout`.
 */
function runsOnce(step: Step): boolean {
  return (
    step.type === "act" ||
    step.type === "computer_use" ||
    step.type === "custom" ||
    (step.type === "assert_visual" && step.critical_review) ||
    (step.type === "assert_dom" && step.timeout !== undefined)
  );
}

/**
 * Run a computer-use task and add its cost to the unit's. When the task
 * throws part-way through, the model calls it already paid for are added
 * before the error goes on, so `budget_usd` sees them.
 */
async function computerUseCounted(
  opts: Parameters<typeof runComputerUseTask>[0],
  ctx: StepContext,
): Promise<Awaited<ReturnType<typeof runComputerUseTask>>> {
  const spent = { value: 0 };
  let result: Awaited<ReturnType<typeof runComputerUseTask>>;
  try {
    result = await runComputerUseTask({ ...opts, spent });
  } catch (err) {
    ctx.cost.value += spent.value;
    throw err;
  }
  ctx.cost.value += result.costUsd;
  return result;
}

async function handleComputerUse(
  step: Extract<Step, { type: "computer_use" }>,
  ctx: StepContext,
  origin: StepOrigin,
): Promise<Partial<StepResult>> {
  const { text: task, variables } = modelText(step.task, ctx, origin);
  const result = await computerUseCounted(
    {
      page: ctx.page,
      task,
      model: ctx.models.computerUse,
      maxIterations: step.max_iterations,
      ...withVariables(variables),
    },
    ctx,
  );
  const { reachedLimit, ...output } = result;
  if (reachedLimit) throw new ComputerUseLimitError(task, result.iterations);
  return { status: "pass", output };
}

async function handleCustom(
  step: Extract<Step, { type: "custom" }>,
  ctx: StepContext,
  origin: StepOrigin,
): Promise<Partial<StepResult>> {
  // Custom handlers are loaded via dynamic import. They must export a default
  // async function (step, ctx) => Partial<StepResult>.
  const handlerPath = step.handler;
  if (origin === "model" || !ctx.allowCustomHandlers) throw new CustomHandlerRefusedError(handlerPath, origin);
  try {
    // A Windows path such as C:\\x.js is not something import() takes; its URL is.
    const mod = (await import(path.isAbsolute(handlerPath) ? pathToFileURL(handlerPath).href : handlerPath)) as {
      default?: (s: typeof step, c: StepContext) => Promise<Partial<StepResult>>;
    };
    if (!mod.default) {
      throw new Error(`Custom handler ${handlerPath} has no default export`);
    }
    const result = await mod.default({ ...step, inputs: mapTexts(step.inputs, (text) => stepText(text, ctx, origin)) }, ctx);
    // `{}` is a pass, as before. Nothing at all, or a status there is not, says nothing about the page.
    if (typeof result !== "object" || result === null) throw new Error('it returned nothing. Return an object such as { status: "pass" }');
    if (!["pass", "warn", "fail", "skip"].includes(result.status ?? "pass")) {
      throw new Error(`it returned the status ${JSON.stringify(result.status)}. Return pass, warn, fail or skip`);
    }
    return result;
  } catch (err) {
    throw new Error(
      `Custom handler ${handlerPath} failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
      { cause: err },
    );
  }
}
