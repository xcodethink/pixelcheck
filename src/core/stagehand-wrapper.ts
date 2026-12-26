import * as path from "node:path";
import * as fs from "node:fs";
import * as net from "node:net";
import {
  buildStealthScript,
  buildStealthLaunchOptions,
  pickProfile,
  findProfileByUaClass,
  type DeviceFingerprint,
} from "../vendor/stealth-core/index.js";
import { proxyUrl as parseProxyUrl } from "./net-guard/policy.js";
import { registerGuard, startScopedGuardProxy } from "./net-guard/scope.js";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
  type Cookie,
} from "playwright";
import { readEnvForFile } from "./private-env.js";
import type { Persona } from "./types.js";
import { meterStagehandCall } from "./stagehand-spend.js";
import { getLogger } from "./logger.js";
import { waitAtMost } from "./browser/close-on-cancel.js";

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
import {
  launchWithBrowserAutoInstall,
  resolveFfmpeg,
  noVideoWarning,
} from "./browser-install.js";
import { scrubHarFile } from "./har-scrub.js";
import { cancelOr, throwIfCallCancelled } from "./call-scope.js";

const log = getLogger("stagehand-wrapper");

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
 * So we launch our OWN Playwright browser + context (with the persona's
 * device settings, stealth when PIXELCHECK_STEALTH=1, recordHar +
 * recordVideo + tracesDir), expose a `--remote-debugging-port`
 * for CDP, and tell Stagehand v3 to connect to that endpoint via its
 * `cdpUrl` option. Stagehand's V3Context attaches to our existing browser
 * and operates on the active page.
 *
 * Result: same browser used for both Stagehand AI primitives (act / extract
 * / observe) and direct Playwright operations (mouse, keyboard, screenshot,
 * recorder, computer-use), AND we keep HAR / video / trace recording.
 */

export interface StagehandWrapperOptions {
  persona: Persona;
  artifactsDir: string;
  modelName?: string;
  apiKey?: string;
  headless?: boolean;
  /** Cookies to inject after init (e.g. admin auth cookies) */
  cookies?: Cookie[];
  /** User data dir for persistent context (extension scenarios) */
  userDataDir?: string;
  /** Enable Playwright tracing */
  recordTrace?: boolean;
  /**
   * Known secret values to remove from the recorded HAR (see har-scrub.ts).
   * Called when the browser closes, so values a scenario read during the
   * run are included.
   */
  harSecrets?: () => readonly string[];
}

export interface StagehandWrapper {
  /** Adapter that exposes Stagehand v3's act/extract/observe with the
   * v2-style object-arg signature our handlers expect. Lets the rest of
   * the codebase ignore v3's positional API. */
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
 * Resolve the right device fingerprint for a persona.
 * Priority: explicit ua_class → device_class random.
 */
function resolveFingerprintForPersona(persona: Persona): DeviceFingerprint {
  if (persona.ua_class) {
    const found = findProfileByUaClass(persona.ua_class);
    if (found) return found;
  }
  return pickProfile(persona.device_class);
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
 * PIXELCHECK_STEALTH=1 makes the session hide that the browser is automated:
 * the launch flags below, and the init script that rewrites navigator
 * properties, WebGL vendor strings, canvas exports and audio output. Off
 * otherwise, since that script changes what the page draws and reports. The
 * persona's device settings (user agent, viewport, pixel ratio, touch, locale,
 * time zone) apply either way.
 */
function stealthEnabled(): boolean {
  return process.env.PIXELCHECK_STEALTH === "1";
}

/** Launch flags whose only purpose is to hide automation from the page. */
const STEALTH_ONLY_ARGS: ReadonlySet<string> = new Set([
  "--disable-blink-features=AutomationControlled",
  "--disable-features=AutomationControlled",
]);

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
 * Ports handed out by getFreePort() but not yet confirmed bound by the
 * Chromium instance that asked for them. The OS won't return the same
 * port to two *simultaneously open* listeners, but once we close our
 * probe listener the freed ephemeral port can be re-handed to another
 * unit's getFreePort() before this unit's Chromium binds it — and the
 * tool fans units out in parallel. Reserving here lets concurrent callers
 * skip a port that's mid-handoff.
 */
const reservedCdpPorts = new Set<number>();

function releaseCdpPort(port: number): void {
  reservedCdpPorts.delete(port);
}

/**
 * Ask the OS for an unused TCP port and reserve it process-locally so a
 * concurrent unit doesn't pick the same just-freed port. There is still a
 * tiny race against an *external* process binding the port between our
 * close and Chromium's bind, but the in-process collision (the realistic
 * one under our own fan-out) is closed. Caller MUST releaseCdpPort once
 * Chromium owns the port (or on launch failure).
 */
function getFreePort(maxTries = 20): Promise<number> {
  return new Promise((resolve, reject) => {
    const attempt = (triesLeft: number): void => {
      const srv = net.createServer();
      srv.unref();
      srv.on("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        if (!addr || typeof addr !== "object") {
          srv.close();
          reject(new Error("getFreePort: server.address() returned null"));
          return;
        }
        const port = addr.port;
        if (reservedCdpPorts.has(port) && triesLeft > 0) {
          // Collided with an in-flight reservation — release the probe
          // socket and try for a different port.
          srv.close(() => attempt(triesLeft - 1));
          return;
        }
        reservedCdpPorts.add(port);
        srv.close(() => resolve(port));
      });
    };
    attempt(maxTries);
  });
}

/**
 * Probe `http://localhost:<port>/json/version` until Chromium's CDP HTTP
 * endpoint responds, then return its `webSocketDebuggerUrl`. Stagehand
 * v3's `cdpUrl` connect path requires a WebSocket URL (not HTTP) — the
 * connection is raw CDP-over-WebSocket. Chromium's `--remote-debugging-
 * port=N` flag advertises the right ws URL inside the /json/version
 * response payload.
 */
export async function waitForCdpWsEndpoint(
  port: number,
  timeoutMs = 10_000,
): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    // A cancelled call (or a unit past its time limit) has closed the
    // browser: its endpoint will not come up, so stop waiting for it.
    throwIfCallCancelled();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) {
        const data = (await res.json()) as { webSocketDebuggerUrl?: string };
        if (data.webSocketDebuggerUrl) return data.webSocketDebuggerUrl;
      }
    } catch {
      // Not ready yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(
    `Chromium CDP endpoint at port ${port} did not advertise a webSocketDebuggerUrl within ${timeoutMs}ms`,
  );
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

/** The model Stagehand uses when the caller names none. */
export const DEFAULT_STAGEHAND_MODEL = "claude-sonnet-4-6";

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
  // we prefix with "anthropic/" — works for newer models like
  // claude-sonnet-4-6 that the legacy map didn't list.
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
  const cdpPort = await getFreePort();
  let browser: Browser;
  try {
    browser = await launchWithBrowserAutoInstall((extraArgs) =>
      chromium.launch({
        headless: opts.headless,
        args: [`--remote-debugging-port=${cdpPort}`, ...extraArgs],
      }),
    );
  } catch (err) {
    releaseCdpPort(cdpPort);
    throw err;
  }
  try {
    const cdpWsUrl = await waitForCdpWsEndpoint(cdpPort);
    return { browser, cdpWsUrl };
  } catch (err) {
    await browser.close().catch(() => undefined);
    throw err;
  } finally {
    // Chromium owns the port now (or is gone); stop reserving it.
    releaseCdpPort(cdpPort);
  }
}

/**
 * Attach Stagehand v3 to a browser launched by `launchChromiumWithCdp`, with
 * the same bounded init as the session wrapper. On failure Stagehand's own
 * session is closed; the browser belongs to the caller, who must close it.
 */
export async function attachStagehandToCdp(
  Ctor: StagehandCtor,
  cdpWsUrl: string,
  opts: { modelName?: string; apiKey?: string },
): Promise<StagehandV3Instance> {
  const stagehand = new Ctor(
    buildStagehandConfig(cdpWsUrl, opts.modelName, opts.apiKey),
  );
  try {
    await raceWithTimeout(
      stagehand.init(),
      stagehandInitTimeoutMs(),
      "stagehand.init()",
    );
  } catch (err) {
    // Its close talks to the browser, which may be what stopped init.
    await waitAtMost(stagehand.close({ force: true }));
    throw err;
  }
  return stagehand;
}

export async function createStagehandWrapper(
  opts: StagehandWrapperOptions,
): Promise<StagehandWrapper> {
  fs.mkdirSync(opts.artifactsDir, { recursive: true });

  const fingerprint = resolveFingerprintForPersona(opts.persona);
  const stealth = stealthEnabled();
  const harPath = path.join(opts.artifactsDir, "network.har");
  // Playwright writes the HAR itself when the context closes, with cookies,
  // auth headers and request bodies in it. It lands under this name first;
  // every path that closes the context then calls finishHar(), which writes
  // the scrubbed copy to `harPath` and deletes this one.
  const rawHarPath = path.join(opts.artifactsDir, "network.unscrubbed.har");
  const finishHar = (): void => {
    let secrets: readonly string[] = [];
    try {
      secrets = opts.harSecrets?.() ?? [];
    } catch {
      // The structural scrub (headers, cookies, credential fields) still runs.
    }
    const result = scrubHarFile(rawHarPath, harPath, secrets);
    if (result.status === "dropped") {
      log.warn({ reason: result.reason }, "network log not kept: it could not be scrubbed");
    }
  };
  const videoDir = path.join(opts.artifactsDir, "video");
  // Recording video needs Playwright's ffmpeg, a separate download from the
  // browser. Without it the first page fails to open and the whole run is
  // lost, so record without video and say so. When the registry cannot be
  // read, record as before and let Playwright name what is missing.
  const ffmpeg = resolveFfmpeg();
  const recordVideo = ffmpeg === null || ffmpeg.present;
  const warnings: string[] = ffmpeg && !ffmpeg.present ? [noVideoWarning(ffmpeg)] : [];
  if (!recordVideo) {
    log.warn({ expected: ffmpeg?.executablePath }, "ffmpeg missing: recording without video");
  }
  const tracesDir = opts.recordTrace
    ? path.join(opts.artifactsDir, "trace")
    : undefined;
  if (tracesDir) fs.mkdirSync(tracesDir, { recursive: true });

  const proxyEnv = opts.persona.proxy_env;
  const proxyUrl = proxyEnv ? readEnvForFile(proxyEnv) : undefined;
  // Inside an MCP tool call the browser goes through the network guard
  // (src/core/net-guard), which forwards through the persona's proxy, if
  // any. The server closes the guard when the call ends.
  const personaProxy = proxyUrl ? parseProxyUrl(proxyUrl) : undefined;
  if (proxyUrl && !personaProxy) {
    throw new Error(`The persona's proxy (${proxyEnv}) is not a proxy address. Set it to one such as http://host:port.`);
  }
  const guard = await startScopedGuardProxy(personaProxy);

  const stealthOpts = buildStealthLaunchOptions({
    fingerprint,
    languages: [opts.persona.locale, opts.persona.language],
    locale: opts.persona.locale,
    timezone: opts.persona.timezone,
    viewport: opts.persona.viewport,
    headless: opts.headless ?? true,
    proxy: guard ? guard.proxy : proxyUrl ? { server: proxyUrl } : undefined,
    recordHarPath: rawHarPath,
    recordVideoDir: recordVideo ? videoDir : undefined,
    tracesDir,
    userDataDir: opts.userDataDir,
  });

  // Dynamic-import Stagehand so the project still typechecks if the package
  // is missing in odd environments. Checked BEFORE launching Chromium: a
  // missing package used to throw after launch and leave the browser running.
  const mod = (await import("@browserbasehq/stagehand").catch(() => null)) as
    | { Stagehand?: new (...args: unknown[]) => unknown }
    | null;

  if (!mod || !mod.Stagehand) {
    throw new Error(
      "Stagehand not installed. Run `npm install @browserbasehq/stagehand`.",
    );
  }

  // Pick a free port for Chromium's remote-debugging endpoint and append
  // the flag onto the launch args. Stagehand v3 will connect to this URL.
  const cdpPort = await getFreePort();
  const launchArgs = [
    ...(stealth
      ? stealthOpts.args
      : stealthOpts.args.filter((arg) => !STEALTH_ONLY_ARGS.has(arg))),
    `--remote-debugging-port=${cdpPort}`,
  ];
  // Released exactly once, on every path. A second release after Chromium
  // took the port, made once the browser has closed and the OS may have
  // handed the number to another unit, would drop that unit's reservation.
  let portReleased = false;
  const releasePort = (): void => {
    if (portReleased) return;
    portReleased = true;
    releaseCdpPort(cdpPort);
  };

  // Launch Playwright. Persistent (userDataDir) and ephemeral paths diverge
  // because Playwright's API requires distinct entry points.
  let browser: Browser | undefined;
  let context: BrowserContext;

  // Both launch paths are wrapped so a fresh machine missing the
  // headless-shell binary self-heals (download + retry once) instead of
  // crashing with a raw Playwright "Executable doesn't exist" stack. See
  // launchWithBrowserAutoInstall in browser-install.ts.
  if (opts.userDataDir) {
    context = await launchWithBrowserAutoInstall((extraArgs) =>
      chromium.launchPersistentContext(opts.userDataDir!, {
        args: [...launchArgs, ...extraArgs],
        headless: stealthOpts.headless,
        viewport: stealthOpts.viewport,
        deviceScaleFactor: stealthOpts.deviceScaleFactor,
        hasTouch: stealthOpts.hasTouch,
        locale: stealthOpts.locale,
        timezoneId: stealthOpts.timezoneId,
        extraHTTPHeaders: stealthOpts.extraHTTPHeaders,
        proxy: stealthOpts.proxy,
        recordHar: stealthOpts.recordHar,
        recordVideo: stealthOpts.recordVideo,
      }),
    ).catch((err: unknown) => {
      releasePort();
      throw err;
    });
  } else {
    browser = await launchWithBrowserAutoInstall((extraArgs) =>
      chromium.launch({
        args: [...launchArgs, ...extraArgs],
        headless: stealthOpts.headless,
        proxy: stealthOpts.proxy,
        tracesDir: stealthOpts.tracesDir,
      }),
    ).catch((err: unknown) => {
      releasePort();
      throw err;
    });
    try {
      context = await browser.newContext({
        viewport: stealthOpts.viewport,
        deviceScaleFactor: stealthOpts.deviceScaleFactor,
        hasTouch: stealthOpts.hasTouch,
        locale: stealthOpts.locale,
        timezoneId: stealthOpts.timezoneId,
        extraHTTPHeaders: stealthOpts.extraHTTPHeaders,
        recordHar: stealthOpts.recordHar,
        recordVideo: stealthOpts.recordVideo,
      });
    } catch (err) {
      const failure = cancelOr(err);
      await browser.close().catch(() => undefined);
      releasePort();
      throw failure;
    }
  }

  registerGuard(context, guard);

  // From here until we return the wrapper, the caller has no `close()` to
  // call — any setup step that throws must tear down what we launched, or
  // Chromium outlives the run (inside the MCP server: indefinitely).
  // Whether the failure is the call's cancel is decided before the
  // teardown, which a cancel arriving later must not change.
  const abortLaunch = async (err: unknown): Promise<never> => {
    const failure = cancelOr(err);
    await context.close().catch(() => undefined);
    if (browser) await browser.close().catch(() => undefined);
    finishHar();
    releasePort();
    throw failure;
  };

  const page =
    context.pages()[0] ?? (await context.newPage().catch(abortLaunch));

  // Stealth runtime patches, only with PIXELCHECK_STEALTH=1 — pre-navigation,
  // applies to every new page
  if (stealth) {
    try {
      await context.addInitScript(buildStealthScript(fingerprint));
    } catch (err) {
      log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "failed to inject stealth init script",
      );
    }
  }

  // Cookies (e.g. admin auth)
  if (opts.cookies && opts.cookies.length > 0) {
    await context.addCookies(opts.cookies).catch(abortLaunch);
  }

  // Playwright tracing — only on non-persistent contexts (persistent
  // contexts in some Playwright versions reject tracing.start)
  if (tracesDir && !opts.userDataDir) {
    try {
      await context.tracing.start({
        screenshots: true,
        snapshots: true,
        sources: true,
      });
    } catch {
      // tracing not supported on this context — skip silently
    }
  }

  // Wait for Chromium's CDP endpoint to come up + read the WebSocket URL
  // from /json/version. Stagehand v3 wants the ws://... endpoint (raw CDP
  // over WebSocket); the http:// form is silently rejected with a 404.
  let cdpWsUrl: string;
  try {
    cdpWsUrl = await waitForCdpWsEndpoint(cdpPort);
  } catch (err) {
    // Chromium launched but never advertised its CDP ws endpoint — tear
    // down so we don't leak the browser (and free the reserved port).
    const failure = cancelOr(err);
    await context.close().catch(() => undefined);
    if (browser) await browser.close().catch(() => undefined);
    finishHar();
    releasePort();
    throw failure;
  }
  // Chromium now owns the port; concurrent units may reuse the number space.
  releasePort();

  const Ctor = mod.Stagehand as StagehandCtor;
  const stagehandConfig = buildStagehandConfig(
    cdpWsUrl,
    opts.modelName,
    opts.apiKey,
  );

  // The constructor validates its config (e.g. the model) and can throw;
  // Chromium is already running at this point.
  let stagehand: StagehandV3Instance;
  try {
    stagehand = new Ctor(stagehandConfig);
  } catch (err) {
    return abortLaunch(err);
  }

  try {
    await raceWithTimeout(
      stagehand.init(),
      stagehandInitTimeoutMs(),
      "stagehand.init()",
    );
  } catch (err) {
    // init hung or threw — tear down everything we launched (Stagehand's
    // CDP session + our Playwright browser) so a wedged init doesn't leak
    // Chromium past the runner's per-unit deadline.
    const failure = cancelOr(err);
    await stagehand.close({ force: true }).catch(() => undefined);
    await context.close().catch(() => undefined);
    if (browser) await browser.close().catch(() => undefined);
    finishHar();
    throw failure;
  }

  // v2-style adapter: handlers / instruction-mutator / primitives keep
  // calling { action: "x" } / { instruction: "x", schema } object-arg form.
  // We translate to v3's positional API here.
  //
  // Page targeting: we deliberately do NOT pass `{ page: ourPlaywrightPage }`
  // to v3's act/extract/observe. v3 throws "Failed to resolve V3 Page from
  // Playwright page" — Stagehand's CDP-mode resolver only recognises Page
  // objects from its own V3Context, not the Playwright wrapper we hold.
  //
  // Instead we rely on the CDP target-sharing model: Playwright and
  // Stagehand v3 see the SAME underlying Chrome targets through different
  // wrappers. When our caller navigates `wrapper.page`, the underlying
  // CDP target updates; Stagehand v3's `awaitActivePage()` then picks up
  // that same target as its own V3 Page. Same tab, two wrappers — works
  // correctly because recording (HAR / video / trace) is at the Playwright
  // BrowserContext layer and captures any driver's actions on the target.
  //
  // Every model call goes through the cost guard here, so the handlers and
  // the instruction mutator are covered without each doing it.
  const model = opts.modelName ?? DEFAULT_STAGEHAND_MODEL;
  const metered = <R>(run: () => Promise<R>): Promise<R> => meterStagehandCall(stagehand, model, run);
  const adapter: StagehandLike = {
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
      const r = (await metered(() => stagehand.observe(instruction))) as Array<{
        description?: string;
        selector?: string;
      }>;
      return r;
    },
    close: () => stagehand.close().catch(() => undefined),
  };

  return {
    stagehand: adapter,
    page,
    context,
    fingerprint,
    harPath,
    videoDir,
    tracesDir,
    warnings,
    async close(): Promise<string | undefined> {
      let videoPath: string | undefined;
      try {
        const video = page.video();
        if (video) {
          videoPath = await video.path();
        }
      } catch {
        // ignore
      }

      // Stop tracing first (best-effort)
      if (tracesDir && !opts.userDataDir) {
        try {
          await context.tracing.stop({
            path: path.join(tracesDir, "trace.zip"),
          });
        } catch {
          // ignore
        }
      }

      // Disconnect Stagehand (it does not own the browser since we
      // launched it; close() here is harmless cleanup of v3's CDP session)
      try {
        await stagehand.close({ force: true });
      } catch {
        // ignore
      }

      // Now close OUR Playwright resources — this is what flushes HAR /
      // video to disk, in this strict order.
      try {
        await context.close();
      } catch {
        // ignore
      }
      try {
        if (browser) await browser.close();
      } catch {
        // ignore
      }
      finishHar();

      return videoPath;
    },
  };
}
