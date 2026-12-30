import * as fs from "node:fs";
import * as path from "node:path";
import pLimit from "p-limit";
import type { Page } from "playwright";
import { getLogger } from "./logger.js";
import { deleteAtExit, keepAtExit } from "./delete-at-exit.js";
import { createOwnedTempDir } from "./temp-dir.js";

const log = getLogger("runner");
import type {
  Persona,
  Scenario,
  ProjectConfig,
  ScenarioRunResult,
  AuditRun,
  StepResult,
  Issue,
  DimensionScore,
  UnitNotRun,
} from "./types.js";
import { createStagehandWrapper } from "./stagehand-wrapper.js";
import { agentNeed, requireAgentFor } from "./needs-agent.js";
import { Recorder } from "./recorder.js";
import { screenshotMasked } from "./masked-screenshot.js";
import { PAGE_READ_LIMIT_MS } from "./page-read-limit.js";
import { executeStep, type StepContext } from "../handlers/index.js";
import { readInterpolatedEnvKeys } from "./scenario.js";
import { RunGuard, type NetGuardMode } from "./net-guard/run-guard.js";
import { writtenUrls } from "./written-urls.js";
import { handlersNotLoaded } from "./custom-handlers.js";
import { isSecretCredential, resolvePersonaSecrets } from "./persona.js";
import { ensureReportsGitignore } from "./report-dir.js";
import { createTempInbox } from "./email.js";
import { OriginThrottle, originOf } from "./throttle.js";
import {
  buildAdminCookies,
  getStripeSecrets,
  buildRedactPatterns,
} from "./secrets.js";
import type { CriticResult } from "./critic.js";
import { stepReason } from "./step-problems.js";
import { BASELINE_CREATED, type DiffResult } from "./visual-diff.js";
import { RESULT_SCHEMA_VERSION } from "./result-schema.js";
import { getCostGuard, withCostRun } from "./cost-guard.js";
import {
  CallCancelledError,
  callSignal,
  runInCallScope,
  settlesWithin,
  STOPPED_WORK_WAIT_MS,
} from "./call-scope.js";
import { pageAbandoned } from "./abandoned-pages.js";
import { uniqueIssues } from "./unique-issues.js";
import { checkedTag, claimRunDir, runStamp } from "./run-dir.js";
import { overallScore, runSummary, unitStatus } from "./unit-result.js";
import { budgetSpent } from "./not-run.js";
import { AgentEventBus, attachConsoleLogger } from "../agent/events.js";
import { ObserverServer } from "../observer/server.js";
import { redactEvent } from "../observer/redact-event.js";
import { SessionStore } from "../observer/session-store.js";
import { SessionRegistry } from "../observer/session-registry.js";
import { startScreencast, type ScreencastHandle } from "../observer/screencast.js";
import { runAutonomousLoop } from "../agent/agent-loop.js";
import { reportProgress } from "./jobs/progress.js";

export { claimRunDir } from "./run-dir.js";

export interface RunnerOptions {
  config: ProjectConfig;
  personas: Map<string, Persona>;
  scenarios: Scenario[];
  matrix: Array<{ scenario: Scenario; personaId: string }>;
  outputRoot: string;
  concurrency?: number;
  budgetUsd?: number;
  headless?: boolean;
  tag?: string;
  /** Path to the baselines directory (for visual regression). Optional. */
  baselineDir?: string;
  /** Whether to record Playwright trace for each unit */
  recordTrace?: boolean;
  /** Enable event system (for live observer). Default: false */
  observe?: boolean;
  /** Observer dashboard port. Default: 3847 */
  observerPort?: number;
  /** Verbose event logging. Default: false */
  verbose?: boolean;
  /**
   * The network guard (src/core/net-guard/run-guard.ts): each unit's pages
   * reach the addresses in the config and the scenario, and no other private
   * or local address. `auto` guards every unit it can be used for, `on`
   * throws when it cannot be used, `off` (the default) opens everything.
   * Inside an MCP tool call the call's own guard applies whatever this says.
   */
  netGuard?: NetGuardMode;
  /**
   * Load the handler files that `custom` steps name, and run their code on
   * this machine. Default false: such a step fails and says how to allow it.
   */
  allowCustomHandlers?: boolean;
  /**
   * A unit that missed one of its success criteria does not pass: it is
   * `pass_with_issues` at best. Default false: the criteria it missed are in
   * its `agent_summary` and do not change its status.
   */
  needsEveryCriterion?: boolean;
}

/**
 * A unit that did not run to completion: it crashed, hit the wall-clock
 * deadline, could not open its start page, or had no API key. Its
 * ScenarioRunResult still says `fail`, the same status a unit gets when it
 * finishes and finds serious problems; this list is how a caller tells the
 * two apart. It is not persisted in the AuditRun.
 */
export interface UnitExecutionFailure {
  scenario_id: string;
  persona_id: string;
  /** Why the unit did not complete, as recorded when it stopped. */
  error: string;
  /** A screenshot of the page when the unit stopped, if one was taken. */
  screenshot_path?: string;
}

/**
 * Run the full (persona × scenario) matrix with concurrency control.
 *
 * Rules:
 *   - Different units run in parallel up to global concurrency.
 *   - Same target origin uses an OriginThrottle to serialize within-host work
 *     so we don't trip rate limits / WAFs.
 *   - Budget cap stops new units from starting once exceeded.
 */
export async function runAudit(
  opts: RunnerOptions,
): Promise<{
  audit: AuditRun;
  eventBus?: AgentEventBus;
  executionFailures: UnitExecutionFailure[];
  /** What the run could not do, one line each, without duplicates (e.g. no video). */
  warnings: string[];
}> {
  // Each audit gets its own cost-guard run scope. Two concurrent
  // runAudit() calls (eg. parallel MCP tool dispatches into the runner)
  // see separate per-run counters and never interfere. The persistent
  // daily ledger is still shared across processes via the file lock
  // inside CostGuard.recordUsage.
  return withCostRun(() => runAuditInner(opts));
}

async function runAuditInner(
  opts: RunnerOptions,
): Promise<{
  audit: AuditRun;
  eventBus?: AgentEventBus;
  executionFailures: UnitExecutionFailure[];
  /** What the run could not do, one line each, without duplicates (e.g. no video). */
  warnings: string[];
}> {
  await requireAgentFor(opts.matrix.map((m) => m.scenario));
  // Before anything is written: with "on", a run the guard cannot be used for does not start.
  const guard = await RunGuard.prepare(
    opts.netGuard ?? "off",
    new Set(opts.matrix.flatMap((m) => opts.personas.get(m.personaId) ?? [])),
  );

  const concurrency = opts.concurrency ?? opts.config.default_concurrency;
  const limit = pLimit(concurrency);
  const throttle = new OriginThrottle();
  const budget = opts.budgetUsd ?? opts.config.budget_usd;

  const tag = checkedTag(opts.tag ?? opts.config.project_name);
  const { runId, runDir } = claimRunDir(
    opts.outputRoot,
    runStamp(),
    tag,
  );
  // Reports land in the user's project by default; keep them out of git.
  ensureReportsGitignore(opts.outputRoot);
  reportProgress({ doing: "opening the site", partial: { files: runDir } });

  const stripeSecrets = getStripeSecrets();
  const redactPatterns = buildRedactPatterns(opts.config.redact_patterns);

  // Create top-level event bus for the run
  const runEventBus = opts.observe
    ? new AgentEventBus(runId)
    : undefined;
  if (runEventBus) {
    attachConsoleLogger(runEventBus, opts.verbose ?? false);
  }

  // Start observer server + session store if observe mode enabled
  let observer: ObserverServer | undefined;
  let sessionStore: SessionStore | undefined;
  let sessionRegistry: SessionRegistry | undefined;
  if (runEventBus && opts.observe) {
    sessionStore = new SessionStore(runId, runDir);
    sessionStore.attach(runEventBus);
    sessionRegistry = new SessionRegistry(runId, runDir);
    sessionRegistry.attach(runEventBus);
    observer = new ObserverServer({
      port: opts.observerPort ?? 3847,
      eventBus: runEventBus,
      sessionStore,
      registry: sessionRegistry,
    });
    await observer.start();
  }

  // Cost guard: reset per-run counters at run start so the run-level cap is
  // measured against this run only. The daily ledger persists across runs.
  getCostGuard().resetRun();

  log.info(
    {
      runId,
      units: opts.matrix.length,
      concurrency,
      budgetUsd: budget,
      costGuard: getCostGuard().snapshot(),
    },
    `run started`,
  );

  const startedAt = new Date().toISOString();
  const startMs = Date.now();
  const results: ScenarioRunResult[] = [];
  const executionFailures: UnitExecutionFailure[] = [];
  const runWarnings = new Set<string>();
  if (!opts.allowCustomHandlers) {
    for (const { scenario } of opts.matrix) {
      const notLoaded = handlersNotLoaded(scenario);
      if (notLoaded) runWarnings.add(notLoaded);
    }
  }
  const totalCost = { value: 0 };
  let stoppedForBudget = false;
  const notRun: UnitNotRun[] = [];
  const leaveOut = (scenario: Scenario, personaId: string, reason: string): void => {
    const persona_display_name = opts.personas.get(personaId)?.display_name ?? personaId;
    notRun.push({ scenario_id: scenario.id, scenario_name: scenario.name, persona_id: personaId, persona_display_name, reason });
  };

  const tasks = opts.matrix.map(({ scenario, personaId }) =>
    limit(async () => {
      if (stoppedForBudget) {
        log.warn(
          { scenarioId: scenario.id, personaId, reason: "budget_exceeded" },
          `unit skipped`,
        );
        leaveOut(scenario, personaId, budgetSpent(budget));
        return;
      }
      const persona = opts.personas.get(personaId);
      if (!persona) {
        log.error(
          { scenarioId: scenario.id, personaId },
          `persona not found for scenario`,
        );
        leaveOut(scenario, personaId, `No persona has the id "${personaId}".`);
        return;
      }
      const origin = originOf(opts.config.base_url);
      // Create per-unit event bus (child of run bus) or standalone
      const unitBus = runEventBus
        ? new AgentEventBus(`${runId}__${personaId}__${scenario.id}`)
        : undefined;
      const unitPersona = resolvePersonaSecrets(persona);
      // Forward unit events to run-level bus, whose subscribers write them to
      // files, stream them to the dashboard and log them: without secrets.
      if (unitBus && runEventBus) {
        const personaSecrets = personaSecretValues(unitPersona);
        unitBus.on("*", (event) =>
          runEventBus.emit(
            "*",
            redactEvent(event, withInterpolatedEnvValues([...redactPatterns, ...personaSecrets])),
          ),
        );
      }
      const { result, executionFailure } = await throttle.run(origin, () =>
        guard.run(
          { persona: unitPersona, scenarioId: scenario.id, urls: () => writtenUrls(opts.config, scenario, unitPersona, stripeSecrets) },
          () =>
            runOne({
              config: opts.config,
              persona: unitPersona,
              scenario,
              runDir,
              headless: opts.headless ?? true,
              stripeSecrets,
              redactPatterns,
              baselineDir: opts.baselineDir,
              recordTrace: opts.recordTrace ?? false,
              eventBus: unitBus,
              observer,
              warnings: runWarnings,
              allowCustomHandlers: opts.allowCustomHandlers ?? false,
              needsEveryCriterion: opts.needsEveryCriterion ?? false,
            }),
        ),
      );
      totalCost.value += result.cost_usd;
      if (totalCost.value >= budget) {
        stoppedForBudget = true;
        log.warn(
          {
            spentUsd: totalCost.value,
            budgetUsd: budget,
          },
          `budget cap reached — no new units will start`,
        );
      }
      results.push(result);
      if (executionFailure) executionFailures.push(executionFailure);
      printUnitSummary(result);
    }),
  );

  await Promise.all(tasks);

  // Shut down observer server
  if (observer) {
    await observer.stop().catch(() => {});
  }
  if (sessionStore) {
    await sessionStore.close();
  }
  if (sessionRegistry) {
    await sessionRegistry.close();
  }

  const finishedAt = new Date().toISOString();
  const summary = runSummary(results, opts.matrix.length, totalCost.value);

  const audit: AuditRun = {
    schema_version: RESULT_SCHEMA_VERSION,
    run_id: runId,
    project_name: opts.config.project_name,
    base_url: opts.config.base_url,
    started_at: startedAt,
    finished_at: finishedAt,
    duration_ms: Date.now() - startMs,
    results,
    ...(notRun.length > 0 && { not_run: notRun }),
    summary,
    config: opts.config,
  };

  // Print failure repro hints
  for (const r of results) {
    if (r.status === "fail") {
      log.info(
        {
          scenarioId: r.scenario_id,
          personaId: r.persona_id,
          reproCmd: `pixelcheck run --scenario ${r.scenario_id} --persona ${r.persona_id} --headed`,
        },
        `repro hint for failed unit`,
      );
    }
  }

  // Scenarios reach `process.env` through `${env.X}` with no allowlist, so a
  // scenario can place any variable this process can read into a URL, an act
  // instruction or a computer-use task. Only nine specific keys are redacted by
  // default; AWS_SECRET_ACCESS_KEY and GITHUB_TOKEN are not among them.
  //
  // Name the variables that were actually read, so an operator running a
  // scenario they did not write can see what it reached for, and redact their
  // values so they at least do not survive into the reports. Neither prevents a
  // scenario from sending a value to a host it names; narrowing that would
  // break existing scenarios and is a decision for the project, not a patch.
  const envKeysRead = readInterpolatedEnvKeys();
  if (envKeysRead.length > 0) {
    log.info(
      { variables: [...envKeysRead].sort() },
      `scenario read ${envKeysRead.length} environment variable(s)`,
    );
  }

  const guardSummary = opts.netGuard === undefined ? undefined : guard.summary();
  if (guardSummary) audit.network_guard = guardSummary;

  audit.redact_patterns = withInterpolatedEnvValues(redactPatterns);
  return { audit, eventBus: runEventBus, executionFailures, warnings: [...runWarnings] };
}

/**
 * `patterns` plus the values of the environment variables scenarios have
 * read so far (see `readInterpolatedEnvKeys`). Short values are skipped:
 * redacting a two-character value would blank unrelated text across the
 * whole report.
 */
function withInterpolatedEnvValues(patterns: readonly string[]): string[] {
  const out = [...patterns];
  for (const key of readInterpolatedEnvKeys()) {
    const value = process.env[key];
    if (value && value.length >= 8 && !out.includes(value)) out.push(value);
  }
  return out;
}

/**
 * The persona's resolved test credentials that are secret (as its file says,
 * else every one but an account name, such as `google_password` or `pin`; see
 * `isSecretCredential`). A value still holding its `${VAR}` placeholder
 * was never resolved and is skipped.
 */
function personaSecretValues(persona: Persona): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(persona.test_credentials ?? {})) {
    if (isSecretCredential(persona, key) && value.length >= 4 && !/\$\{[A-Z0-9_]+\}/.test(value)) {
      out.push(value);
    }
  }
  return out;
}

interface RunOneOpts {
  config: ProjectConfig;
  persona: Persona;
  scenario: Scenario;
  runDir: string;
  headless: boolean;
  stripeSecrets: Record<string, string>;
  /** The run's redaction patterns, also removed from the unit's HAR. */
  redactPatterns: readonly string[];
  baselineDir?: string;
  recordTrace: boolean;
  eventBus?: AgentEventBus;
  observer?: ObserverServer;
  /** The run's warnings; the unit adds what it could not do. */
  warnings?: Set<string>;
  allowCustomHandlers: boolean;
  needsEveryCriterion: boolean;
}

/** Best-effort screenshot of the page at the point a unit stopped. */
async function captureFailureScreenshot(
  page: { screenshot?: (o: { path: string; timeout?: number }) => Promise<unknown> } | undefined,
  unitDir: string,
): Promise<string | undefined> {
  if (!page || typeof page.screenshot !== "function") return undefined;
  const target = path.join(unitDir, "failure.png");
  try {
    // Masked like every other screenshot when it is a real page. A step's
    // capture may still hold the page's masking when a deadline fires; it is
    // waited for up to the page read limit, as other screenshots wait. A page
    // that does not answer the masking within the same 5 s as the screenshot
    // gives no screenshot.
    const real = page as unknown as Page;
    if (typeof real.frames === "function") {
      await screenshotMasked(real, { path: target, timeout: 5_000 }, 5_000, PAGE_READ_LIMIT_MS);
    }
    else await page.screenshot({ path: target, timeout: 5_000 });
    return fs.existsSync(target) ? target : undefined;
  } catch {
    return undefined;
  }
}

async function runOne(
  opts: RunOneOpts,
): Promise<{ result: ScenarioRunResult; executionFailure?: UnitExecutionFailure }> {
  const unitDir = path.join(
    opts.runDir,
    `${opts.persona.id}__${opts.scenario.id}`,
  );

  const startedAt = new Date().toISOString();
  const startMs = Date.now();

  log.info(
    { scenarioId: opts.scenario.id, personaId: opts.persona.id },
    `unit started`,
  );

  opts.eventBus?.emitEvent("session:start", {
    scenario_id: opts.scenario.id,
    scenario_name: opts.scenario.name,
    persona_id: opts.persona.id,
    persona_display_name: opts.persona.display_name,
  });

  let wrapper: Awaited<ReturnType<typeof createStagehandWrapper>> | undefined;
  let profileDir: string | undefined;
  let videoPath: string | undefined;
  let screencastHandle: ScreencastHandle | undefined;
  const cost = { value: 0 };
  const stepResults: StepResult[] = [];
  const criticResults: CriticResult[] = [];
  const diffResults: DiffResult[] = [];
  const issues: Issue[] = [];
  let fingerprintId = "unknown";
  let agentSummary: ScenarioRunResult["agent_summary"];
  // Why the unit did not complete, when it did not. A unit that finished
  // and found problems leaves this unset.
  let executionError: string | undefined;
  let failureScreenshot: string | undefined;
  // At most one failure screenshot per unit. Every path that wants one
  // shares the capture once it has started: a second capture started while
  // the first is in flight would race it for the same file, and once the
  // deadline closes the browser the first one is aborted and would report
  // nothing. A call made before the browser exists starts nothing and is
  // not remembered, so a later failure with the page open can still take
  // one. Callers keep a path they already have when a call returns none.
  let failureCapture: Promise<string | undefined> | undefined;
  const takeFailureScreenshot = (): Promise<string | undefined> => {
    if (failureCapture) return failureCapture;
    const page = wrapper?.page;
    if (!page) return Promise.resolve(undefined);
    // A refused page PixelCheck gave up on may still be open while it closes:
    // it stays out of the report.
    if (pageAbandoned(page)) return Promise.resolve(undefined);
    failureCapture = captureFailureScreenshot(page, unitDir);
    return failureCapture;
  };

  // Per-unit wall-clock deadline. Step (30s) and LLM (120s) timeouts bound
  // individual ops, but a wedged browser/CDP call or unbounded fallback could
  // still hang a unit forever — leaking the browser and blocking the whole
  // matrix `Promise.all`. Race the unit work against a deadline; on timeout
  // force-close the browser (which makes any in-flight op reject) so the unit
  // ends cleanly with a recorded failure.
  const unitDeadlineMs =
    Number(process.env.PIXELCHECK_UNIT_DEADLINE_MS) > 0
      ? Number(process.env.PIXELCHECK_UNIT_DEADLINE_MS)
      : 600_000;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadlineHit = new Promise<"__deadline__">((resolve) => {
    deadlineTimer = setTimeout(() => resolve("__deadline__"), unitDeadlineMs);
  });
  // The unit runs with its own cancel signal, joined to the tool call's
  // when there is one. The deadline aborts it: a browser still starting is
  // then killed by its launcher (there is no wrapper yet to close), one
  // that has started is closed, and model calls stop, so the unit does not
  // carry on past its deadline.
  const unitAbort = new AbortController();
  // Set when the deadline fires. The cancel the unit then fails with is a
  // symptom of the deadline, which records the reason and the issue.
  let deadlineFired = false;
  // Set when the runner stops waiting for a unit still running after its
  // deadline and builds its result without it. The unit then starts no
  // further step and writes no console log, so its files stay as reported.
  let leftRunning = false;
  const outerSignal = callSignal();
  const unitSignal = outerSignal ? AbortSignal.any([outerSignal, unitAbort.signal]) : unitAbort.signal;

  const work = runInCallScope(unitSignal, async (): Promise<void> => {
  try {
    // In here, so that a full disk fails this unit and not the whole run
    // with what its other units have found and cost.
    fs.mkdirSync(unitDir, { recursive: true, mode: 0o700 });

    // Build admin/session cookies only when the scenario targets admin AND an
    // explicit admin_url is configured whose host matches the audit target.
    // Never inject a (possibly global, ADMIN_COOKIE) session cookie
    // into an unrelated origin just because a URL or scenario id contains
    // "/admin" — that would leak the cookie to whatever site is being audited.
    //
    const steps = opts.scenario.steps ?? [];
    const targetsAdmin = steps.some(
      (s) =>
        (s.type === "visit" && s.url.includes("/admin")) ||
        opts.scenario.id.includes("admin"),
    );
    let adminCookies: ReturnType<typeof buildAdminCookies> = [];
    if (targetsAdmin && opts.config.admin_url) {
      try {
        const adminHost = new URL(opts.config.admin_url).hostname;
        const baseHost = new URL(opts.config.base_url).hostname;
        if (adminHost === baseHost) {
          adminCookies = buildAdminCookies(opts.config.admin_url);
        } else {
          log.warn(
            { adminHost, baseHost },
            "skipping admin-cookie injection: admin_url host differs from base_url host",
          );
        }
      } catch {
        log.warn("skipping admin-cookie injection: malformed admin_url/base_url");
      }
    }

    // Persistent storage for extension scenarios. The profile holds the
    // cookies and saved sign-ins of the sites the unit visits, and no later
    // unit reuses it, so it is not kept in the report folder (which is
    // synced, archived and shared): it lives in a temporary folder only this
    // user can open, and is deleted when the unit ends.
    if (opts.scenario.persistent_storage) {
      profileDir = createOwnedTempDir("pixelcheck-profile-");
      // Deleted at exit too, should a stop signal end the process before the unit does.
      deleteAtExit(profileDir);
    }
    const userDataDir = profileDir;

    wrapper = await createStagehandWrapper({
      persona: opts.persona,
      artifactsDir: unitDir,
      modelName: opts.config.models.default,
      apiKey: process.env.ANTHROPIC_API_KEY,
      agent: agentNeed(opts.scenario),
      headless: opts.headless,
      cookies: adminCookies,
      userDataDir,
      recordTrace: opts.recordTrace,
      harSecrets: () =>
        withInterpolatedEnvValues([...opts.redactPatterns, ...personaSecretValues(opts.persona)]),
    });
    fingerprintId = wrapper.fingerprint.id;
    for (const w of wrapper.warnings ?? []) opts.warnings?.add(w);

    // Start screencast if observer is active
    if (opts.observer) {
      screencastHandle = await startScreencast(
        wrapper.page,
        (base64Data) => opts.observer!.broadcastFrame(base64Data),
      ).catch(() => undefined);
    }

    const recorder = new Recorder(wrapper.page, unitDir);

    // Some scenarios need a temp inbox (any check_email step -> create inbox upfront)
    const needsInbox = steps.some((s) => s.type === "check_email");
    const tempInbox = needsInbox ? await createTempInbox() : undefined;

    const ctx: StepContext = {
      page: wrapper.page,
      stagehand: wrapper.stagehand,
      recorder,
      persona: opts.persona,
      scenario: opts.scenario,
      tempInbox,
      models: {
        default: opts.config.models.default,
        critic: opts.config.models.critic,
        computerUse: opts.config.models.computer_use,
      },
      store: tempInbox ? { temp_inbox_address: tempInbox.address } : {},
      criticResults,
      cost,
      stripeSecrets: opts.stripeSecrets,
      baselineDir: opts.baselineDir,
      diffResults,
      allowCustomHandlers: opts.allowCustomHandlers,
    };

    // ── Mode branching: scripted vs autonomous ──────────────────

    if (opts.scenario.mode === "autonomous") {
      // Autonomous mode: goal-driven agent loop
      // Always need an EventBus — create one if not provided by observer
      const loopBus = opts.eventBus ?? new AgentEventBus(
        `${opts.persona.id}__${opts.scenario.id}`,
      );
      const autoResult = await runAutonomousLoop({
        config: opts.config,
        persona: opts.persona,
        scenario: opts.scenario,
        page: wrapper.page,
        stagehand: wrapper.stagehand,
        recorder,
        eventBus: loopBus,
        cost,
        stripeSecrets: opts.stripeSecrets,
        baselineDir: opts.baselineDir,
      });
      stepResults.push(...autoResult.stepResults);
      criticResults.push(...autoResult.criticResults);
      issues.push(...autoResult.issues);
      agentSummary = autoResult.agent_summary;
      if (autoResult.crashError !== undefined) {
        executionError = `Autonomous loop crashed: ${autoResult.crashError}`;
        failureScreenshot = (await takeFailureScreenshot()) ?? failureScreenshot;
      }
    } else {
      // Scripted mode: execute steps sequentially (existing behavior)
      for (const step of steps) {
        // No step starts once the unit's deadline has fired or its call was
        // cancelled, nor in a unit the runner stopped waiting for.
        if (leftRunning || unitSignal.aborted) break;
        opts.eventBus?.emitEvent("step:start", {
          step_id: step.id,
          step_type: step.type,
          instruction: "instruction" in step ? (step as { instruction: string }).instruction : undefined,
        });

        const result = await executeStep(step, ctx);
        stepResults.push(result);

        if (result.status === "fail") {
          opts.eventBus?.emitEvent("step:failed", {
            step_id: step.id,
            step_type: step.type,
            status: result.status,
            error: result.error,
            duration_ms: result.duration_ms,
          });
        } else {
          opts.eventBus?.emitEvent("step:complete", {
            step_id: step.id,
            step_type: step.type,
            status: result.status,
            duration_ms: result.duration_ms,
            execution_method: result.execution_method,
          });
        }

        if (result.status === "fail" && step.critical) {
          log.error(
            {
              scenarioId: opts.scenario.id,
              stepId: step.id,
              error: stepReason(result) ?? null,
            },
            `critical step failed — aborting unit`,
          );
          break;
        }
        if (result.status === "fail" || result.status === "warn") {
          log.warn({ scenarioId: opts.scenario.id, stepId: step.id, stepType: step.type, status: result.status, error: stepReason(result) ?? null }, "step did not pass");
        }

        // A skipped CRITICAL step means the user could not complete the action
        // (all `act` layers exhausted, fallback: skip). Status aggregation only
        // looks at fail/warn, so without this a scenario whose critical journey
        // step was skipped would report PASS — "looks green but the journey
        // can't complete". Record a critical issue so it fails.
        if (result.status === "skip" && step.critical) {
          log.error(
            { scenarioId: opts.scenario.id, stepId: step.id },
            "critical step skipped — the journey could not complete",
          );
          issues.push({
            severity: "critical",
            description: `Critical step "${step.id}" (${step.type}) was skipped — the action could not be performed, so this journey cannot complete.`,
            recommendation:
              "Investigate why the step's selectors/agent could not perform the action; a critical step should not rely on fallback: skip.",
          });
        }
      }
    }

    if (!leftRunning) recorder.flushConsoleLog();
  } catch (err) {
    // The cancel the deadline sends is a symptom of it: the deadline records
    // the reason and the issue. The browser setup reports a failure as the
    // cancel only when it was caught after the cancel, so a failure from
    // before the deadline that reaches here after it, once its teardown has
    // finished, is still recorded. Decided now, so a crash from before the
    // deadline keeps its reason while its screenshot is being taken.
    const symptom = deadlineFired && err instanceof CallCancelledError;
    const description = `Scenario crashed: ${err instanceof Error ? err.message : String(err)}`;
    // The first failure recorded is the cause; a later one, including the
    // throw a deadline's forced close produces, does not replace its reason.
    if (!symptom) executionError ??= description;
    failureScreenshot = (await takeFailureScreenshot()) ?? failureScreenshot;
    if (!symptom) {
      issues.push({
        severity: "critical",
        description,
        recommendation: "Check the logs and verify environment / credentials.",
      });
    }
  } finally {
    if (screencastHandle) {
      await screencastHandle.stop().catch(() => {});
    }
    if (wrapper) {
      try {
        videoPath = await wrapper.close();
      } catch {
        // ignore
      }
    }
  }
  });

  const outcome = await Promise.race([
    work.then(() => "__done__" as const),
    deadlineHit,
  ]);
  if (deadlineTimer) clearTimeout(deadlineTimer);
  if (outcome === "__deadline__") {
    deadlineFired = true;
    log.error(
      { scenarioId: opts.scenario.id, personaId: opts.persona.id, unitDeadlineMs },
      "unit exceeded wall-clock deadline — forcing teardown",
    );
    const deadlineMessage = `Unit exceeded the ${Math.round(unitDeadlineMs / 1000)}s wall-clock deadline and was aborted.`;
    issues.push({
      severity: "critical",
      description: deadlineMessage,
      recommendation:
        "A browser or LLM operation hung. Raise PIXELCHECK_UNIT_DEADLINE_MS if the unit legitimately needs longer, otherwise investigate the hang.",
    });
    // A reason recorded before the deadline fired is the cause; the unit
    // then hung on its way out.
    const errorBeforeDeadline = executionError;
    // Photograph the page while it is still open, or wait for the capture
    // already under way: once the browser is closed below, no screenshot can
    // be taken and one in flight is aborted. The capture has its own short
    // timeout, so a hung page cannot hold the teardown for long.
    failureScreenshot = (await takeFailureScreenshot()) ?? failureScreenshot;
    // Force teardown so any in-flight browser op rejects and nothing leaks,
    // then let the (now-unblocked) work promise unwind before we aggregate.
    if (screencastHandle) await screencastHandle.stop().catch(() => {});
    if (wrapper) await wrapper.close().catch(() => {});
    // Then stop what has no wrapper to close: a browser still starting, or
    // the rest of a unit whose browser started after the deadline.
    unitAbort.abort(deadlineMessage);
    // The abort stops PixelCheck's own requests, but not a model request
    // Stagehand makes itself: work still waiting on one is left to end in
    // the background, and what it fails with then is a symptom.
    if (!(await settlesWithin(work, STOPPED_WORK_WAIT_MS))) {
      leftRunning = true;
      log.warn(
        { scenarioId: opts.scenario.id, personaId: opts.persona.id, waitedMs: STOPPED_WORK_WAIT_MS },
        "unit still running after its deadline; not waiting for it",
      );
    }
    // Set after the work unwinds: the forced close makes the in-flight
    // operation throw, and that crash is a symptom of the deadline.
    executionError = errorBeforeDeadline ?? deadlineMessage;
  }

  // The browser is closed on both paths above; delete its profile. Chromium
  // can hold files for a moment after it exits, hence the retries.
  if (profileDir) {
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      keepAtExit(profileDir);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      log.warn({ profileDir, reason }, "could not delete the unit's browser profile");
      opts.warnings?.add(
        `The browser profile of ${opts.persona.id}__${opts.scenario.id} could not be deleted (${reason}). ` +
          `It holds the cookies of the sites visited; delete ${profileDir} by hand.`,
      );
    }
  }

  // Aggregate scores from critic results
  const dimensionMap = new Map<string, number[]>();
  for (const cr of criticResults) {
    for (const s of cr.scores) {
      const arr = dimensionMap.get(s.dimension) ?? [];
      arr.push(s.score);
      dimensionMap.set(s.dimension, arr);
    }
  }
  issues.push(...uniqueIssues(criticResults.flatMap((cr) => cr.issues)));
  const scores: DimensionScore[] = Array.from(dimensionMap.entries()).map(
    ([dimension, arr]) => ({
      dimension,
      score: arr.reduce((a, b) => a + b, 0) / arr.length,
      justification: arr.length === 1 ? "From one check" : `Average of ${arr.length} checks`,
    }),
  );
  const overall = overallScore(scores);

  // Add visual regression issues
  const regressions = diffResults.filter((d) => d.regression);
  for (const r of regressions) {
    issues.push({
      severity: "medium",
      dimension: "visual_regression",
      description: `Visual regression: ${r.diffPixels ?? "?"} pixels differ from baseline${r.reason ? ` (${r.reason})` : ""}`,
      recommendation:
        "Open the diff PNG next to the screenshot to inspect the regression. Update baseline if intentional.",
      screenshot: r.diffImagePath,
    });
  }

  // A comparison that could not be made is no regression, and no pass either.
  for (const step of stepResults) {
    if (step.step_type !== "screenshot" && step.step_type !== "assert_visual") continue;
    const diff = (step.output as { diff?: DiffResult } | undefined)?.diff;
    if (diff && !diff.computed && diff.reason !== BASELINE_CREATED) {
      opts.warnings?.add(`Screenshots were not compared with their baseline: ${diff.reason ?? "no reason was given"}`);
    }
  }

  // Determine final status
  const status = unitStatus(issues, stepResults, opts.needsEveryCriterion ? agentSummary?.criteria_missed : []);

  opts.eventBus?.emitEvent("session:end", {
    scenario_id: opts.scenario.id,
    persona_id: opts.persona.id,
    status,
    // Absent when the unit was not scored: its 0 is not a score.
    ...(scores.length > 0 ? { overall_score: overall } : {}),
    total_actions: stepResults.length,
    cost_usd: cost.value,
    issues_count: issues.length,
  });

  const result: ScenarioRunResult = {
    scenario_id: opts.scenario.id,
    scenario_name: opts.scenario.name,
    persona_id: opts.persona.id,
    persona_display_name: opts.persona.display_name,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    duration_ms: Date.now() - startMs,
    status,
    fingerprint_id: fingerprintId,
    // Copies: a unit left running after its deadline may still add to its
    // own lists, and the result must not change once it is built.
    steps: [...stepResults],
    scores,
    overall_score: overall,
    issues: [...issues],
    artifacts: {
      video: videoPath,
      // Absent when nothing was recorded or the log could not be scrubbed.
      har: wrapper && fs.existsSync(wrapper.harPath) ? wrapper.harPath : undefined,
      console_log: path.join(unitDir, "console.log"),
    },
    cost_usd: cost.value,
    agent_summary: agentSummary,
  };
  if (executionError === undefined) return { result };
  return {
    result,
    executionFailure: {
      scenario_id: opts.scenario.id,
      persona_id: opts.persona.id,
      error: executionError,
      ...(failureScreenshot ? { screenshot_path: failureScreenshot } : {}),
    },
  };
}

function printUnitSummary(r: ScenarioRunResult): void {
  log.info(
    {
      scenarioId: r.scenario_id,
      personaId: r.persona_id,
      status: r.status,
      // Absent when the unit was not scored: its 0 is not a score.
      ...(r.scores.length > 0 ? { score: Number(r.overall_score.toFixed(1)) } : {}),
      issuesCount: r.issues.length,
      costUsd: Number(r.cost_usd.toFixed(3)),
      durationMs: r.duration_ms,
    },
    `unit complete`,
  );
}
