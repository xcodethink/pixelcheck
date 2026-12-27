/**
 * Opening the browser context an audit unit runs in: launch the browser with
 * the persona's device, put it behind the network guard, set its cookies,
 * and record the network log, the video and (when asked) a trace.
 *
 * What drives the page afterwards is the caller's business. The
 * natural-language component attaches in `stagehand-wrapper.ts`, and needs
 * the debugging port this module opens only on request; everything else
 * works on the Playwright page returned here.
 *
 * The three parts are kept apart so that each can change alone:
 * - `chromiumArgs` holds every switch that only Chromium understands;
 * - `openContext` is the only place that names the browser to launch;
 * - `UnitRecording` owns the files, and what is done to them on close.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { chromium, type Browser, type BrowserContext, type Cookie, type Page } from "playwright";

import {
  buildStealthLaunchOptions,
  buildStealthScript,
  findProfileByUaClass,
  pickProfile,
  type DeviceFingerprint,
  type StealthLaunchOptions,
} from "../../vendor/stealth-core/index.js";
import { launchWithBrowserAutoInstall, noVideoWarning, resolveFfmpeg } from "../browser-install.js";
import { cancelOr } from "../call-scope.js";
import { scrubHarFile } from "../har-scrub.js";
import { getLogger } from "../logger.js";
import { proxyUrl as parseProxyUrl } from "../net-guard/policy.js";
import type { GuardProxy } from "../net-guard/proxy.js";
import { registerGuard, startScopedGuardProxy } from "../net-guard/scope.js";
import { readEnvForFile } from "../private-env.js";
import type { Persona } from "../types.js";
import { reserveDebuggingPort, waitForCdpWsEndpoint } from "./debugging-port.js";

const log = getLogger("launch-context");

export interface LaunchContextOptions {
  /** Whose device, language, time zone and proxy the browser takes on. */
  persona: Persona;
  /** Where the network log, video and trace go; created when missing. */
  artifactsDir: string;
  /** Default true. */
  headless?: boolean;
  /** Cookies to set before the first page is used (e.g. admin auth cookies) */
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
  /**
   * Open Chromium's remote debugging port as well, and return its address as
   * `debuggingUrl`. Any program on this machine can connect to it while the
   * browser is open, so it is asked for only by what cannot work without it.
   */
  debuggingPort?: boolean;
}

export interface LaunchedContext {
  page: Page;
  context: BrowserContext;
  /** The resolved fingerprint */
  fingerprint: DeviceFingerprint;
  /**
   * Where the scrubbed HAR is written on close. The file exists only after
   * that, and not at all when nothing was recorded or the recording could
   * not be scrubbed.
   */
  harPath: string;
  videoDir: string;
  /** Trace dir (if enabled) */
  tracesDir?: string;
  /** What this run could not do, one line each. Empty when nothing was left out. */
  warnings: readonly string[];
  /** The browser's debugging WebSocket address; only with `debuggingPort`. */
  debuggingUrl?: string;
  /**
   * Finish the trace, run `beforeContextCloses` (disconnecting whatever is
   * attached to the browser), then close the context and the browser, which
   * writes the network log and the video. Returns the video's path, if any.
   * Never throws.
   */
  close(opts?: { beforeContextCloses?: () => Promise<unknown> }): Promise<string | undefined>;
  /**
   * Close the browser without keeping its trace, for a caller whose own
   * setup failed. Never throws.
   */
  discard(): Promise<void>;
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

/** Every switch the launch passes that only Chromium understands. */
function chromiumArgs(device: StealthLaunchOptions, stealth: boolean): string[] {
  return stealth ? [...device.args] : device.args.filter((arg) => !STEALTH_ONLY_ARGS.has(arg));
}

/** The files one unit records, and what becomes of them when its browser closes. */
interface UnitRecording {
  harPath: string;
  /** Where Playwright writes the network log, with its secrets still in it. */
  rawHarPath: string;
  videoDir: string;
  /** False when Playwright's ffmpeg is missing. */
  recordVideo: boolean;
  tracesDir?: string;
  warnings: string[];
  /** Write the scrubbed network log and delete the raw one. Call once the context has closed. */
  finishHar(): void;
}

function planRecording(opts: LaunchContextOptions): UnitRecording {
  const harPath = path.join(opts.artifactsDir, "network.har");
  // Playwright writes the HAR itself when the context closes, with cookies,
  // auth headers and request bodies in it. It lands under this name first;
  // every path that closes the context then calls finishHar(), which writes
  // the scrubbed copy to `harPath` and deletes this one.
  const rawHarPath = path.join(opts.artifactsDir, "network.unscrubbed.har");
  // Recording video needs Playwright's ffmpeg, a separate download from the
  // browser. Without it the first page fails to open and the whole run is
  // lost, so record without video and say so. When the registry cannot be
  // read, record as before and let Playwright name what is missing.
  const ffmpeg = resolveFfmpeg();
  const recordVideo = ffmpeg === null || ffmpeg.present;
  if (!recordVideo) {
    log.warn({ expected: ffmpeg?.executablePath }, "ffmpeg missing: recording without video");
  }
  const tracesDir = opts.recordTrace ? path.join(opts.artifactsDir, "trace") : undefined;
  if (tracesDir) fs.mkdirSync(tracesDir, { recursive: true });
  return {
    harPath,
    rawHarPath,
    videoDir: path.join(opts.artifactsDir, "video"),
    recordVideo,
    tracesDir,
    warnings: ffmpeg && !ffmpeg.present ? [noVideoWarning(ffmpeg)] : [],
    finishHar: () => {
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
    },
  };
}

/**
 * The network guard for this context, inside an MCP tool call
 * (src/core/net-guard), and the proxy the browser is launched with. The guard
 * forwards through the persona's proxy, if any. The server closes the guard
 * when the call ends.
 */
async function guardAndProxy(
  persona: Persona,
): Promise<{ guard: GuardProxy | undefined; proxy: { server: string } | undefined }> {
  const proxyEnv = persona.proxy_env;
  const proxyUrl = proxyEnv ? readEnvForFile(proxyEnv) : undefined;
  const personaProxy = proxyUrl ? parseProxyUrl(proxyUrl) : undefined;
  if (proxyUrl && !personaProxy) {
    throw new Error(`The persona's proxy (${proxyEnv}) is not a proxy address. Set it to one such as http://host:port.`);
  }
  const guard = await startScopedGuardProxy(personaProxy);
  return { guard, proxy: guard ? guard.proxy : proxyUrl ? { server: proxyUrl } : undefined };
}

/**
 * Launch the browser and open its context. Persistent (userDataDir) and
 * ephemeral paths diverge because Playwright's API requires distinct entry
 * points; a persistent context is its own browser.
 *
 * Both launch paths are wrapped so a fresh machine missing the
 * headless-shell binary self-heals (download + retry once) instead of
 * crashing with a raw Playwright "Executable doesn't exist" stack. See
 * launchWithBrowserAutoInstall in browser-install.ts.
 */
async function openContext(
  device: StealthLaunchOptions,
  args: string[],
  userDataDir: string | undefined,
): Promise<{ browser?: Browser; context: BrowserContext }> {
  const contextOptions = {
    viewport: device.viewport,
    deviceScaleFactor: device.deviceScaleFactor,
    hasTouch: device.hasTouch,
    locale: device.locale,
    timezoneId: device.timezoneId,
    extraHTTPHeaders: device.extraHTTPHeaders,
    recordHar: device.recordHar,
    recordVideo: device.recordVideo,
  };
  if (userDataDir) {
    const context = await launchWithBrowserAutoInstall((extraArgs) =>
      chromium.launchPersistentContext(userDataDir, {
        ...contextOptions,
        args: [...args, ...extraArgs],
        headless: device.headless,
        proxy: device.proxy,
      }),
    );
    return { context };
  }
  const browser = await launchWithBrowserAutoInstall((extraArgs) =>
    chromium.launch({
      args: [...args, ...extraArgs],
      headless: device.headless,
      proxy: device.proxy,
      tracesDir: device.tracesDir,
    }),
  );
  try {
    return { browser, context: await browser.newContext(contextOptions) };
  } catch (err) {
    const failure = cancelOr(err);
    await browser.close().catch(() => undefined);
    throw failure;
  }
}

/**
 * Launch a browser and open the context one audit unit runs in. When any
 * step after the launch throws, what was launched is closed first: until this
 * returns, the caller has nothing to close, and Chromium would outlive the
 * run (inside the MCP server: indefinitely).
 */
export async function launchContext(opts: LaunchContextOptions): Promise<LaunchedContext> {
  fs.mkdirSync(opts.artifactsDir, { recursive: true });
  const fingerprint = resolveFingerprintForPersona(opts.persona);
  const stealth = stealthEnabled();
  const recording = planRecording(opts);
  const { tracesDir } = recording;
  const { guard, proxy } = await guardAndProxy(opts.persona);

  const device = buildStealthLaunchOptions({
    fingerprint,
    languages: [opts.persona.locale, opts.persona.language],
    locale: opts.persona.locale,
    timezone: opts.persona.timezone,
    viewport: opts.persona.viewport,
    headless: opts.headless ?? true,
    proxy,
    recordHarPath: recording.rawHarPath,
    recordVideoDir: recording.recordVideo ? recording.videoDir : undefined,
    tracesDir,
    userDataDir: opts.userDataDir,
  });
  const args = chromiumArgs(device, stealth);
  const port = opts.debuggingPort ? await reserveDebuggingPort() : undefined;
  if (port) args.push(port.arg);

  let browser: Browser | undefined;
  let context: BrowserContext;
  try {
    ({ browser, context } = await openContext(device, args, opts.userDataDir));
  } catch (err) {
    port?.release();
    throw err;
  }
  registerGuard(context, guard);

  const closeBrowser = async (): Promise<void> => {
    // Closing the context is what writes the network log and the video.
    await context.close().catch(() => undefined);
    if (browser) await browser.close().catch(() => undefined);
    recording.finishHar();
  };

  let page: Page;
  let debuggingUrl: string | undefined;
  try {
    page = context.pages()[0] ?? (await context.newPage());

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
    if (opts.cookies && opts.cookies.length > 0) await context.addCookies(opts.cookies);

    // Playwright tracing — only on non-persistent contexts (persistent
    // contexts in some Playwright versions reject tracing.start)
    if (tracesDir && !opts.userDataDir) {
      try {
        await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
      } catch {
        // tracing not supported on this context — skip silently
      }
    }

    if (port) debuggingUrl = await waitForCdpWsEndpoint(port.port);
  } catch (err) {
    // Whether the failure is the call's cancel is decided before the
    // teardown, which a cancel arriving later must not change.
    const failure = cancelOr(err);
    await closeBrowser();
    port?.release();
    throw failure;
  }
  // Chromium now owns the port; concurrent units may reuse the number space.
  port?.release();

  return {
    page,
    context,
    fingerprint,
    harPath: recording.harPath,
    videoDir: recording.videoDir,
    tracesDir,
    warnings: recording.warnings,
    ...(debuggingUrl === undefined ? {} : { debuggingUrl }),
    discard: closeBrowser,
    async close({ beforeContextCloses } = {}): Promise<string | undefined> {
      let videoPath: string | undefined;
      try {
        const video = page.video();
        if (video) videoPath = await video.path();
      } catch {
        // ignore
      }
      // Stop tracing first (best-effort)
      if (tracesDir && !opts.userDataDir) {
        try {
          await context.tracing.stop({ path: path.join(tracesDir, "trace.zip") });
        } catch {
          // ignore
        }
      }
      try {
        await beforeContextCloses?.();
      } catch {
        // ignore
      }
      await closeBrowser();
      return videoPath;
    },
  };
}
