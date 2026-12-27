import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright";
import type { DeviceFingerprint } from "../vendor/stealth-core/index.js";
import { AGENT_INSTALL_COMMAND, findAgentComponent, requireAgentComponent } from "./agent-component.js";
import { meterStagehandCall } from "./stagehand-spend.js";
import { getLogger } from "./logger.js";
import { DEFAULT_STAGEHAND_MODEL } from "./models.js";
import { waitAtMost } from "./browser/close-on-cancel.js";
import { reserveDebuggingPort, waitForCdpWsEndpoint } from "./browser/debugging-port.js";
import { launchContext, type LaunchContextOptions } from "./browser/launch-context.js";
import { launchWithBrowserAutoInstall } from "./browser-install.js";
import { cancelOr } from "./call-scope.js";
import type { AgentNeed } from "./needs-agent.js";

export { waitForCdpWsEndpoint };

/**
 * Shape of the log records Stagehand hands to a host-supplied logger.
 *
 * Declared locally rather than imported: the package exports this type only
 * from a deep internal path, and pinning to that path would break on any
 * upstream reorganisation.
 */
interface StagehandLogLine {
  message: string;
  category?: string;
  level?: number;
  auxiliary?: Record<string, { value: string; type: string }>;
}

/**
 * Stagehand wrapper (Stagehand v3 + Playwright over CDP).
 *
 * Strategy:
 * Stagehand v3 dropped Playwright BrowserContext as its substrate and went
 * CDP-native. v3's `LocalBrowserLaunchOptions` is a strict zod schema with
 * NO support for HAR / video / Playwright tracing. We need those for
 * audit artifact persistence (`runner.ts` writes `result.har`, the CLI
 * `--trace` flag, video evidence for failed audits).
 *
 * So we launch our OWN Playwright browser + context (`launchContext`: the
 * persona's device settings, stealth when PIXELCHECK_STEALTH=1, recordHar +
 * recordVideo + tracesDir), expose a `--remote-debugging-port`
 * for CDP, and tell Stagehand v3 to connect to that endpoint via its
 * `cdpUrl` option. Stagehand's V3Context attaches to our existing browser
 * and operates on the active page.
 *
 * Result: same browser used for both Stagehand AI primitives (act / extract
 * / observe) and direct Playwright operations (mouse, keyboard, screenshot,
 * recorder, computer-use), AND we keep HAR / video / trace recording.
 */

export interface StagehandWrapperOptions extends Omit<LaunchContextOptions, "debuggingPort"> {
  modelName?: string;
  apiKey?: string;
  /**
   * Whether this run uses Stagehand (see needs-agent.ts). Without it the
   * browser opens no debugging port, and the wrapper's `stagehand` rejects
   * every call. Default "required".
   */
  agent?: AgentNeed;
}

export interface StagehandWrapper {
  /** Adapter that exposes Stagehand v3's act/extract/observe with the
   * v2-style object-arg signature our handlers expect. Lets the rest of
   * the codebase ignore v3's positional API. In a run opened without
   * Stagehand, each of them rejects and says how to install it. */
  stagehand: StagehandLike;
  /** The active Playwright Page (owned by us, not by Stagehand) */
  page: Page;
  /** The active Playwright BrowserContext (owned by us) */
  context: BrowserContext;
  /** The resolved fingerprint */
  fingerprint: DeviceFingerprint;
  /**
   * Where the scrubbed HAR is written when the wrapper closes. The file
   * exists only after `close()`, and not at all when nothing was recorded or
   * the recording could not be scrubbed.
   */
  harPath: string;
  /** Video dir */
  videoDir: string;
  /** Trace dir (if enabled) */
  tracesDir?: string;
  /**
   * What this run could not do, one line each: today only "video not
   * recorded" when Playwright's ffmpeg is missing. Absent or empty when
   * nothing was left out.
   */
  warnings?: readonly string[];
  /** Close the wrapper and return the recorded video path if any */
  close(): Promise<string | undefined>;
}

export interface StagehandLike {
  page: Page;
  context: BrowserContext;
  /**
   * `variables` fills `%name%` placeholders in `action`: Stagehand sends the
   * model only their names and puts the values into what it types.
   */
  act(arg: string | { action: string; variables?: Record<string, string> }): Promise<unknown>;
  extract<T = unknown>(
    arg: string | { instruction: string; schema?: unknown },
  ): Promise<T>;
  observe(
    arg: string | { instruction: string },
  ): Promise<Array<{ description?: string; selector?: string }>>;
  close(): Promise<void>;
}

/**
 * Stagehand v3's `act` arguments for an adapter call: the instruction, then
 * its `variables` as options when there are any. Stagehand sends the model
 * only the variables' names.
 */
export function stagehandActArgs(
  arg: Parameters<StagehandLike["act"]>[0],
): [string] | [string, { variables: Record<string, string> }] {
  if (typeof arg === "string") return [arg];
  const { action, variables } = arg;
  return variables && Object.keys(variables).length > 0 ? [action, { variables }] : [action];
}

/**
 * Bound on how long we wait for Stagehand's `init()` to attach to our
 * already-launched browser. v3's init does CDP discovery + a model probe;
 * if the model endpoint black-holes (or the CDP attach wedges) init never
 * returns and the wrapper — which has ALREADY launched Chromium — hangs
 * forever, leaking the browser + CDP port past the runner's per-unit
 * deadline (which can't reach into a never-resolved wrapper promise to
 * tear it down). Configurable; default 60s.
 */
function stagehandInitTimeoutMs(): number {
  const raw = Number(process.env.PIXELCHECK_STAGEHAND_INIT_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 60_000;
}

/**
 * Race a promise against a wall-clock deadline. On timeout the returned
 * promise rejects; the underlying work keeps running in the background, so
 * the caller is responsible for tearing down whatever it owns (here: the
 * browser, which abandons the wedged init).
 */
async function raceWithTimeout<T>(
  work: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${ms}ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The slice of a Stagehand v3 instance this codebase calls. Declared locally
 * for the same reason as StagehandLogLine: the package's own class type sits
 * behind a deep internal path.
 */
export interface StagehandV3Instance {
  init(): Promise<void>;
  act(instruction: string, options?: unknown): Promise<unknown>;
  extract(
    instruction: string,
    schema?: unknown,
    options?: unknown,
  ): Promise<unknown>;
  observe(instruction: string, options?: unknown): Promise<unknown>;
  close(opts?: { force?: boolean }): Promise<void>;
  readonly metrics: Promise<Record<string, number> | undefined>;
  readonly context: {
    activePage(): { url(): string } | undefined;
    pages(): Array<{ url(): string }>;
  };
}

export type StagehandCtor = new (
  cfg: Record<string, unknown>,
) => StagehandV3Instance;

export { DEFAULT_STAGEHAND_MODEL };

/**
 * Build the Stagehand v3 constructor config for attaching to a browser we
 * launched ourselves. Shared by the session wrapper and the one-shot
 * primitives so both get the same model routing and the same logger: the
 * primitives used to build their own config without a logger, which sent
 * Stagehand's output to stdout.
 */
export function buildStagehandConfig(
  cdpWsUrl: string,
  modelName: string | undefined,
  apiKey: string | undefined,
): Record<string, unknown> {
  // Stagehand v3 ModelConfiguration: nested object form. Unlike v2.5's
  // static modelToProviderMap, v3 routes through @ai-sdk/anthropic when
  // we prefix with "anthropic/" — works for newer models that
  // the legacy map didn't list.
  const baseModel = modelName ?? DEFAULT_STAGEHAND_MODEL;
  const stagehandModel = baseModel.includes("/")
    ? baseModel
    : `anthropic/${baseModel}`;

  return {
    env: "LOCAL",
    // cdpUrl lives INSIDE `localBrowserLaunchOptions`, not at the top
    // level — Stagehand v3 reads `lbo.cdpUrl` to decide between attach
    // and launch. Putting it at top level is silently ignored and
    // Stagehand launches its own browser, parallel to ours, breaking
    // the shared-target model.
    localBrowserLaunchOptions: {
      cdpUrl: cdpWsUrl,
    },
    model: {
      modelName: stagehandModel,
      apiKey,
    },
    verbose: process.env.AUDIT_DEBUG === "1" ? 2 : 1,
    disablePino: true,
    // Route Stagehand's own logging into ours.
    //
    // `disablePino: true` makes Stagehand fall back to a console.log-based
    // logger, and console.log is stdout. In `explore` that meant 92 lines of
    // internal LLM traffic — accessibility-tree dumps, raw response objects,
    // token counts — landing in the result stream next to a six-line summary.
    // Anyone redirecting to a file got the former and had to find the latter
    // inside it. Under the MCP server, stdout is the protocol channel.
    //
    // `run` was already correct: structured logs to stderr, summary to stdout.
    // This makes `explore` behave the same way rather than inverting it, and
    // the detail is still available at debug level or in LOG_FILE.
    logger: (line: StagehandLogLine) => {
      const log = getLogger("stagehand");
      const context = {
        category: line.category,
        ...(line.auxiliary
          ? {
              auxiliary: Object.fromEntries(
                Object.entries(line.auxiliary).map(([k, v]) => [k, v.value]),
              ),
            }
          : {}),
      };
      // Stagehand's own chatter is not a problem report; only its level 0 is.
      // Mapping everything to warn would make every audit look alarming.
      if (line.level === 0) log.warn(context, line.message);
      else log.debug(context, line.message);
    },
  };
}

/**
 * Launch a plain Playwright Chromium with a remote-debugging port, and return
 * it with the CDP WebSocket URL Stagehand v3 attaches to.
 *
 * Used by the one-shot `act` and `extract` primitives. They need a real
 * Playwright BrowserContext for their collectors (white-box, performance,
 * console) and Stagehand only for the AI calls. Letting Stagehand launch the
 * browser instead hands back a V3Context, which is not a Playwright
 * BrowserContext and has no `.on()`, so attaching the collectors threw on
 * every call.
 *
 * If anything fails after launch, the browser is closed before re-throwing.
 */
export async function launchChromiumWithCdp(opts: {
  headless: boolean;
}): Promise<{ browser: Browser; cdpWsUrl: string }> {
  const cdpPort = await reserveDebuggingPort();
  let browser: Browser;
  try {
    browser = await launchWithBrowserAutoInstall((extraArgs) =>
      chromium.launch({
        headless: opts.headless,
        args: [cdpPort.arg, ...extraArgs],
      }),
    );
  } catch (err) {
    cdpPort.release();
    throw err;
  }
  try {
    const cdpWsUrl = await waitForCdpWsEndpoint(cdpPort.port);
    return { browser, cdpWsUrl };
  } catch (err) {
    await browser.close().catch(() => undefined);
    throw err;
  } finally {
    // Chromium owns the port now (or is gone); stop reserving it.
    cdpPort.release();
  }
}

/**
 * Attach Stagehand v3 to a browser we launched with a debugging port, within
 * a bounded init. On failure Stagehand's own session is closed; the browser
 * belongs to the caller, who must close it.
 *
 * Whether the failure is the call's cancel is decided before that close,
 * which a cancel arriving later must not change.
 */
export async function attachStagehandToCdp(
  Ctor: StagehandCtor,
  cdpWsUrl: string,
  opts: { modelName?: string; apiKey?: string },
): Promise<StagehandV3Instance> {
  let stagehand: StagehandV3Instance;
  try {
    // The constructor validates its config (e.g. the model) and can throw.
    stagehand = new Ctor(buildStagehandConfig(cdpWsUrl, opts.modelName, opts.apiKey));
  } catch (err) {
    throw cancelOr(err);
  }
  try {
    await raceWithTimeout(
      stagehand.init(),
      stagehandInitTimeoutMs(),
      "stagehand.init()",
    );
  } catch (err) {
    const failure = cancelOr(err);
    // Its close talks to the browser, which may be what stopped init.
    await waitAtMost(stagehand.close({ force: true }));
    throw failure;
  }
  return stagehand;
}

/**
 * Give an attached Stagehand v3 the v2-style object-argument calls the
 * handlers, the instruction mutator and the primitives make ({ action: "x" },
 * { instruction: "x", schema }), translated to v3's positional API.
 *
 * Page targeting: we deliberately do NOT pass `{ page: ourPlaywrightPage }`
 * to v3's act/extract/observe. v3 throws "Failed to resolve V3 Page from
 * Playwright page" — Stagehand's CDP-mode resolver only recognises Page
 * objects from its own V3Context, not the Playwright wrapper we hold.
 *
 * Instead we rely on the CDP target-sharing model: Playwright and
 * Stagehand v3 see the SAME underlying Chrome targets through different
 * wrappers. When our caller navigates `wrapper.page`, the underlying
 * CDP target updates; Stagehand v3's `awaitActivePage()` then picks up
 * that same target as its own V3 Page. Same tab, two wrappers — works
 * correctly because recording (HAR / video / trace) is at the Playwright
 * BrowserContext layer and captures any driver's actions on the target.
 *
 * Every model call goes through the cost guard here, so the handlers and
 * the instruction mutator are covered without each doing it.
 */
function stagehandAdapter(
  stagehand: StagehandV3Instance,
  model: string,
  page: Page,
  context: BrowserContext,
): StagehandLike {
  const metered = <R>(run: () => Promise<R>): Promise<R> => meterStagehandCall(stagehand, model, run);
  return {
    page,
    context,
    act: (arg) => {
      const [instruction, options] = stagehandActArgs(arg);
      return metered(() => (options ? stagehand.act(instruction, options) : stagehand.act(instruction)));
    },
    extract: <T>(arg: unknown) => {
      if (typeof arg === "string") {
        return metered(() => stagehand.extract(arg) as Promise<T>);
      }
      const a = arg as { instruction: string; schema?: unknown };
      if (a.schema !== undefined) {
        return metered(() => stagehand.extract(a.instruction, a.schema) as Promise<T>);
      }
      return metered(() => stagehand.extract(a.instruction) as Promise<T>);
    },
    observe: async (arg) => {
      const instruction = typeof arg === "string" ? arg : arg.instruction;
      return (await metered(() => stagehand.observe(instruction))) as Array<{
        description?: string;
        selector?: string;
      }>;
    },
    close: () => stagehand.close().catch(() => undefined),
  };
}

/**
 * Stands in for Stagehand in a run opened without it. A custom step's
 * handler still gets `ctx.stagehand`; calling it says what is missing.
 */
function noAgent(page: Page, context: BrowserContext): StagehandLike {
  const refuse = (method: string) => async (): Promise<never> => {
    throw new Error(
      `stagehand.${method}() needs the natural-language component and ANTHROPIC_API_KEY, and this browser was opened without one of them. ` +
        `Install the component with \`${AGENT_INSTALL_COMMAND}\`, set the key, then run the scenario again.`,
    );
  };
  return {
    page,
    context,
    act: refuse("act"),
    extract: refuse("extract"),
    observe: refuse("observe"),
    close: async () => undefined,
  };
}

/** Stagehand's class when the run needs it, or may use it and it is there. Null otherwise. */
async function stagehandFor(need: AgentNeed, apiKey: string | undefined): Promise<StagehandCtor | null> {
  // Without a key it can do nothing, so there is no reason to open a debugging port for it.
  if (need === "none" || (need === "if-installed" && !apiKey)) return null;
  if (need === "required") return requireAgentComponent("This scenario");
  const found = await findAgentComponent();
  return found.found ? found.Stagehand : null;
}

/**
 * Open the browser context an audit unit runs in, with Stagehand attached
 * when the run needs it.
 */
export async function createStagehandWrapper(
  opts: StagehandWrapperOptions,
): Promise<StagehandWrapper> {
  const { modelName, apiKey, agent = "required", ...launch } = opts;

  // Checked BEFORE launching Chromium: a missing package used to throw after
  // launch and leave the browser running.
  const Stagehand = await stagehandFor(agent, apiKey);

  const browser = await launchContext({ ...launch, debuggingPort: Stagehand !== null });
  const session = {
    page: browser.page,
    context: browser.context,
    fingerprint: browser.fingerprint,
    harPath: browser.harPath,
    videoDir: browser.videoDir,
    tracesDir: browser.tracesDir,
    warnings: browser.warnings,
  };
  if (!Stagehand) {
    return { ...session, stagehand: noAgent(browser.page, browser.context), close: () => browser.close() };
  }

  // Until this returns the wrapper, the caller has no `close()` to call: a
  // failed attach must close the browser, or a wedged init leaks Chromium
  // past the runner's per-unit deadline.
  let stagehand: StagehandV3Instance;
  try {
    stagehand = await attachStagehandToCdp(Stagehand, browser.debuggingUrl!, { modelName, apiKey });
  } catch (err) {
    await browser.discard();
    throw err;
  }

  return {
    ...session,
    stagehand: stagehandAdapter(
      stagehand,
      modelName ?? DEFAULT_STAGEHAND_MODEL,
      browser.page,
      browser.context,
    ),
    // Stagehand is disconnected before the context closes. It does not own
    // the browser, since we launched it, so its close only ends its own CDP
    // session.
    close: () => browser.close({ beforeContextCloses: () => stagehand.close({ force: true }) }),
  };
}
