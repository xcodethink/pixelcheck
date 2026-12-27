/**
 * `pixelcheck doctor` — diagnose the local environment before audit run.
 *
 * Why this exists:
 * Pre-T23 a user with a missing ANTHROPIC_API_KEY / wrong Node version
 * / unreachable api.anthropic.com saw a stack trace at first audit
 * attempt. `doctor` runs all health checks UP FRONT so the user sees
 * a single structured "what's broken / what to do" report.
 *
 * Categories:
 *   - Runtime: Node / npm / OS / arch
 *   - Config: ANTHROPIC_API_KEY / config.yaml / scenarios/ / personas/
 *   - Network: HTTPS_PROXY / NODE_EXTRA_CA_CERTS / api.anthropic.com reachable
 *   - Disk: ~/.pixelcheck/ writable + free space
 *
 * Each check returns one of: ok / warn / fail / skip. Doctor exits 0 if
 * no `fail` checks (warnings allowed); 1 if any `fail`.
 *
 * Every check belongs to one of two sections (doctor-sections.ts): what
 * the MCP page tools need (no API key), and what audits and model calls
 * also need. `pixelcheck doctor --for mcp` exits on the first section
 * alone, so a machine without a key can pass. The CLI and the MCP tool
 * also run three live probes the library leaves off by default: launch the
 * browser and open a page, start this package's MCP server and complete a
 * handshake (CLI only), and ask the Models API whether the key is accepted.
 *
 * Verbose mode (--verbose) adds detailed diagnostic context (full env
 * var values via secrets.ts redaction, full path resolution, etc).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { request } from "node:https";
import { URL, fileURLToPath } from "node:url";
import { AGENT_INSTALL_COMMAND, findAgentComponent, type AgentLookup } from "../core/agent-component.js";
import { BROWSER_TITLE, OTHER_BROWSERS, type OtherBrowser } from "../core/browser/browser-name.js";
import { findBrowser } from "../core/browser/other-browsers.js";
import { pixelcheckHome } from "../core/home-dir.js";
import { redactText } from "../core/url-redaction.js";
import { proxyVariable } from "../core/net-guard/policy.js";
import { INSTALL_GUIDE, SECTION_TITLES, browserStarted, keyMissing, sectionFailures, type DoctorSection } from "./doctor-sections.js";
import { isShippedAgent } from "./install-agent.js";
import {
  browsersRoot,
  cftPlatformToken,
  ensureFfmpeg,
  ensureHeadlessShell,
  resolveFfmpeg,
  resolveHeadlessShell,
} from "../core/browser-install.js";

const esmRequire = createRequire(import.meta.url);

export type CheckStatus = "ok" | "warn" | "fail" | "skip";

export interface DoctorCheck {
  name: string;
  status: CheckStatus;
  message: string;
  /** Which readiness section the check belongs to; runDoctor sets it. */
  section?: DoctorSection;
  /** Verbose diagnostic detail (printed only with --verbose). */
  detail?: string;
  /** What to do if status is `fail` or `warn`. */
  remedy?: string;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  /** Aggregate exit code: 0 if no `fail`, 1 if any. */
  exitCode: 0 | 1;
}

export interface DoctorOptions {
  verbose?: boolean;
  /** Skip network-dependent checks (CI / offline / air-gapped). */
  skipNetwork?: boolean;
  /** Skip the Playwright Chromium binary check. CI runners on the unit
   * matrix don't pre-install chromium (integration.yml does). End users
   * see this check on every `pixelcheck doctor` invocation. */
  skipBrowser?: boolean;
  /** Where to look for project config / scenarios / personas. Defaults to cwd. */
  projectDir?: string;
  /**
   * Attempt to self-heal a missing headless-shell binary by downloading it
   * (bypassing Playwright's bundled extractor, which can hang on some hosts).
   * Wired to `pixelcheck doctor --fix`.
   */
  fix?: boolean;
  /** Sink for self-heal progress lines (defaults to no-op). */
  onFixProgress?: (line: string) => void;
  /** Launch the headless browser once and open a page. Off by default;
   *  the CLI and the MCP tool turn it on. Skipped with `skipBrowser`. */
  launchBrowser?: boolean;
  /** Start this package's MCP server and complete a handshake. Off by
   *  default; the CLI turns it on. Skipped with `skipBrowser`. */
  mcpHandshake?: boolean;
  /** With a key set, ask the Models API whether it is accepted (free, 5 s
   *  timeout). Off by default; skipped with `skipNetwork`. */
  verifyKey?: boolean;
  /** Replacements for the live probes, for tests. */
  probes?: Partial<DoctorProbes>;
}

/** What the Models API said about a key. */
export type KeyVerdict =
  | { kind: "accepted" }
  | { kind: "rejected"; status: 401 | 403 }
  | { kind: "unknown"; reason: string };

/** The live probes behind `launchBrowser`, `mcpHandshake`, `verifyKey` and
 *  the reachability check. */
export interface DoctorProbes {
  launchBrowser: () => Promise<void>;
  mcpHandshake: () => Promise<{ version: string; tools: number }>;
  verifyKey: (key: string) => Promise<KeyVerdict>;
  /** A HEAD request to api.anthropic.com (5 s timeout), run when the network
   *  is not skipped and the key is not being checked. */
  reachAnthropic: () => Promise<DoctorCheck>;
}

// ─────────────────────────────────────────────────────────────
// Individual checks
// ─────────────────────────────────────────────────────────────

/**
 * The floor `package.json` actually declares.
 *
 * It is 22.12, not 22.0: the browser-automation engine (Stagehand) declares
 * `^20.19.0 || >=22.12.0`, so on 22.0 to 22.11 doctor said the environment
 * was fine and the engine was then run on a Node it does not support.
 *
 * This check used to accept Node 18 and print "(>= 18 required)", which is a
 * doctor telling a user their environment is fine when the package they just
 * installed disagrees. `engines.node` has said `>=22.0.0` since v2.0.0, and `>=20.0.0` before that;
 * moved past 18, and CI dropped 18 at the same time because vitest 4 imports
 * `util.styleText`. A user on 18 got a green line here and then failures with
 * no connection to it.
 *
 * Kept as a literal rather than read from package.json at runtime: the file is
 * not reliably resolvable from a globally installed bin, and a health check
 * that can itself fail to load is worse than one that repeats a number. The
 * contract test below pins the two together.
 */
const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 12;
const MIN_NODE = `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}`;

/** Whether a Node version (`22.12.0`, `v24.1.0`) is at or above the floor. */
export function meetsNodeFloor(version: string): boolean {
  const [major = NaN, minor = NaN] = version.replace(/^v/, "").split(".").map((n) => parseInt(n, 10));
  if (Number.isNaN(major) || Number.isNaN(minor)) return false;
  return major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
}

function checkNodeVersion(): DoctorCheck {
  const v = process.versions.node;
  if (meetsNodeFloor(v)) {
    return {
      name: "Node.js version",
      status: "ok",
      message: `v${v} (>= ${MIN_NODE} required)`,
    };
  }
  return {
    name: "Node.js version",
    status: "fail",
    message: `v${v} is below the supported floor of ${MIN_NODE}`,
    remedy:
      `Upgrade to Node.js ${MIN_NODE} or later. Node 20 reached end-of-life on ` +
      `2026-04-30 and is no longer supported as of v2.0.0. See ${INSTALL_GUIDE}`,
  };
}

/** Exported so a test can pin it against `engines.node`. */
export const _MIN_NODE_MAJOR_FOR_TESTS = MIN_NODE_MAJOR;
/** The full floor, `22.12`, for the same test. */
export const _MIN_NODE_FOR_TESTS = MIN_NODE;

function checkPlatform(): DoctorCheck {
  const supported = ["darwin", "linux", "win32"];
  const platform = process.platform;
  const arch = process.arch;
  if (supported.includes(platform)) {
    return {
      name: "Platform",
      status: "ok",
      message: `${platform} ${arch}`,
    };
  }
  return {
    name: "Platform",
    status: "warn",
    message: `${platform} ${arch} not in tested matrix`,
    remedy:
      `Tier-1 platforms: macOS / Linux / Windows. See ${INSTALL_GUIDE}`,
  };
}

/**
 * True for values copied from an example instead of a real key:
 * `sk-ant-...`, `sk-ant-xxxx`, `<your key>`, `your-api-key-here`.
 */
export function looksLikePlaceholder(key: string): boolean {
  const k = key.trim();
  return (
    k.includes("...") ||
    k.includes("…") ||
    /^sk-ant-(x+|\*+)?$/i.test(k) ||
    /[<>]/.test(k) ||
    /your[-_ ]?(api[-_ ]?)?key|placeholder|changeme|replace[-_ ]?me/i.test(k)
  );
}

function checkApiKey(): DoctorCheck {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) {
    return {
      name: "ANTHROPIC_API_KEY",
      status: "skip",
      message:
        "not set, and most uses do not need it: the AI that calls PixelCheck does the reviews and the audits. " +
        "The command line needs it for explore, benchmark, calibrate and the steps of run that a model does, and the MCP tools for " +
        "calibrate_critic and the act and note steps of act.",
    };
  }
  if (looksLikePlaceholder(key)) {
    return {
      name: "ANTHROPIC_API_KEY",
      status: "warn",
      message: "set to a placeholder, not a real key",
      remedy:
        "Unset it, or replace it with a key from https://console.anthropic.com/settings/keys.",
    };
  }
  if (!key.startsWith("sk-ant-")) {
    return {
      name: "ANTHROPIC_API_KEY",
      status: "warn",
      message: "set, but format looks unusual (expected sk-ant-...)",
      detail: `Key starts with: ${key.slice(0, 8)}...`,
      remedy:
        "Verify your key at https://console.anthropic.com/settings/keys.",
    };
  }
  return {
    name: "ANTHROPIC_API_KEY",
    status: "ok",
    message: "set",
    detail: `${key.slice(0, 12)}... (${key.length} chars)`,
  };
}

/**
 * The projects in this folder and in its projects/ folder, relative to it:
 * `pixelcheck init projects/my-app` leaves the person one or two folders
 * above the project. Of a home folder only projects/ is looked at: macOS
 * asks for permission when a program looks into Documents or Downloads.
 */
function projectsBelow(dir: string): string[] {
  const foldersIn = (parent: string): string[] => {
    try {
      return fs.readdirSync(parent, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules")
        .map((e) => path.join(parent, e.name));
    } catch {
      return [];
    }
  };
  return [...(dir === os.homedir() ? [] : foldersIn(dir)), ...foldersIn(path.join(dir, "projects"))]
    .filter((d) => fs.existsSync(path.join(d, "config.yaml")) && fs.existsSync(path.join(d, "scenarios")))
    .map((d) => path.relative(dir, d));
}

function checkConfigYaml(projectDir: string, below: readonly string[]): DoctorCheck {
  const configPath = path.join(projectDir, "config.yaml");
  if (fs.existsSync(configPath)) {
    return {
      name: "config.yaml",
      status: "ok",
      message: `found at ${configPath}`,
    };
  }
  if (below.length > 0) {
    return {
      name: "config.yaml",
      status: "ok",
      message: `found in ${below.join(", ")}; run ${below.length > 1 ? "one" : "it"} with \`pixelcheck run --project ${below[0]}\``,
    };
  }
  return {
    name: "config.yaml",
    status: "warn",
    message: "not found",
    remedy: "Run `pixelcheck init` to scaffold a new project.",
  };
}

function checkScenariosDir(projectDirs: readonly string[]): DoctorCheck {
  const scenariosDirs = projectDirs.map((d) => path.join(d, "scenarios")).filter((d) => fs.existsSync(d));
  if (scenariosDirs.length === 0) {
    return {
      name: "scenarios/ directory",
      status: "warn",
      message: "not found",
      remedy:
        "Create scenarios/ with at least one *.yaml. Run `pixelcheck init` to scaffold.",
    };
  }
  const files = scenariosDirs.flatMap((d) => fs.readdirSync(d)).filter((f) => f.endsWith(".yaml"));
  if (files.length === 0) {
    return {
      name: "scenarios/ directory",
      status: "warn",
      message: "exists but contains no *.yaml files",
      remedy: "Add at least one scenario .yaml file.",
    };
  }
  return {
    name: "scenarios/ directory",
    status: "ok",
    message: `${files.length} scenario file(s)`,
  };
}

function checkPersonasDir(projectDirs: readonly string[]): DoctorCheck {
  const personasDirs = projectDirs.map((d) => path.join(d, "personas")).filter((d) => fs.existsSync(d));
  if (personasDirs.length === 0) {
    return {
      name: "personas/ directory",
      status: "skip",
      message: "not found (built-in personas will be used)",
    };
  }
  const files = personasDirs.flatMap((d) => fs.readdirSync(d)).filter((f) => f.endsWith(".yaml"));
  return {
    name: "personas/ directory",
    status: files.length > 0 ? "ok" : "skip",
    message:
      files.length > 0
        ? `${files.length} persona file(s), added to the built-in ones`
        : "exists but empty (built-in personas will be used)",
  };
}

/**
 * A proxy setting as doctor shows it: without the login a proxy URL may
 * carry (`http://user:pass@host:port`, or the same without a scheme), and
 * with credential-shaped values removed. The report goes to the terminal
 * and, through the MCP doctor tool, to the model.
 */
export function shownProxySetting(value: string): string {
  // A proxy setting has no path worth showing, so everything up to the last
  // `@` is treated as the login, even when the password holds `/`, `?` or
  // `#` unencoded: when in doubt, more is hidden, never less.
  const at = value.lastIndexOf("@");
  if (at === -1) return redactText(value);
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(value)?.[0] ?? "";
  return `${redactText(scheme + value.slice(at + 1))} (login hidden)`;
}

function checkProxyConfig(): DoctorCheck {
  // Read the way the network guard reads them, so doctor shows the proxy the tools use.
  const httpsProxy = proxyVariable(process.env, "HTTPS_PROXY")?.value;
  const noProxy = proxyVariable(process.env, "NO_PROXY")?.value;
  const ca = process.env.NODE_EXTRA_CA_CERTS;

  const parts: string[] = [];
  if (httpsProxy) parts.push(`HTTPS_PROXY=${shownProxySetting(httpsProxy)}`);
  if (noProxy) parts.push(`NO_PROXY=${noProxy}`);
  if (ca) parts.push(`NODE_EXTRA_CA_CERTS=${ca}`);

  if (parts.length === 0) {
    return {
      name: "Network proxy",
      status: "skip",
      message: "no proxy env vars set (direct connection)",
    };
  }
  return {
    name: "Network proxy",
    status: "ok",
    message: parts.join(" · "),
  };
}

async function checkAnthropicReachable(): Promise<DoctorCheck> {
  const url = "https://api.anthropic.com/v1/messages";
  return new Promise((resolve) => {
    const u = new URL(url);
    const req = request(
      {
        method: "HEAD",
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname,
        timeout: 5000,
      },
      (res) => {
        // Any HTTP response (even 401 / 405 from HEAD on /messages) means
        // we reached the server.
        resolve({
          name: "api.anthropic.com reachable",
          status: "ok",
          message: `HTTP ${res.statusCode}`,
          detail: `Server response: ${res.statusCode} ${res.statusMessage ?? ""}`,
        });
        res.resume();
      },
    );
    req.on("error", (err) => {
      resolve({
        name: "api.anthropic.com reachable",
        status: "fail",
        message: `unreachable: ${err.message}`,
        remedy:
          "Check your firewall / proxy config. For HTTPS_PROXY / NODE_EXTRA_CA_CERTS " +
          `see ${INSTALL_GUIDE}`,
      });
    });
    req.on("timeout", () => {
      req.destroy();
      resolve({
        name: "api.anthropic.com reachable",
        status: "fail",
        message: "timed out after 5s",
        remedy: "Check network / firewall rules.",
      });
    });
    req.end();
  });
}

// ─────────────────────────────────────────────────────────────
// Live probes (off by default; the CLI and the MCP tool turn them on)
// ─────────────────────────────────────────────────────────────

/** First line of an error, short enough for one report line. */
function firstLine(err: unknown, max = 200): string {
  const text = err instanceof Error ? err.message : String(err);
  const line = text.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? "unknown error";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * Launch the headless browser the page tools use and open a page.
 *
 * Playwright's own timeouts cover the launch and the navigation, not
 * opening the page or closing the browser, so the whole probe, cleanup
 * included, has one deadline. On the deadline it stops waiting, asks the
 * browser to close without waiting for that either, and reports a failure.
 * A browser whose launch finishes after the deadline is closed at once.
 *
 * Playwright offers no public way to kill a browser started with
 * `launch()`, which is how the page tools start theirs, so a browser that
 * ignores `close()` stays until the process exits. The CLI exits right
 * after the report; Playwright kills its browsers when the MCP server
 * exits.
 */
export async function launchBrowserProbe(deadlineMs = 40_000): Promise<void> {
  const { chromium } = await import("playwright");
  let browser: { close(): Promise<void> } | undefined;
  let timedOut = false;
  const work = (async () => {
    const launched = await chromium.launch({ headless: true, timeout: 20_000 });
    browser = launched;
    if (timedOut) {
      await launched.close().catch(() => {});
      return;
    }
    try {
      const page = await launched.newPage();
      await page.goto("data:text/html,<title>pixelcheck doctor</title><p>ok</p>", {
        timeout: 10_000,
      });
      const title = await page.title();
      if (title !== "pixelcheck doctor") throw new Error(`the test page loaded with title "${title}"`);
    } finally {
      await launched.close().catch(() => {});
    }
  })();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      void browser?.close().catch(() => {});
      reject(new Error(`the browser did not finish within ${deadlineMs / 1000} s`));
    }, deadlineMs);
  });
  try {
    await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** The built MCP server next to this module (dist/commands → dist/mcp). */
export const MCP_SERVER_ENTRY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../mcp/server.js",
);

/** Start the MCP server, complete a handshake, list its tools, stop it. */
export async function mcpHandshakeProbe(
  entry: string = MCP_SERVER_ENTRY,
  timeoutMs = 15_000,
): Promise<{ version: string; tools: number }> {
  if (!fs.existsSync(entry)) throw new Error(`the server file is missing: ${entry}`);
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: { ...(process.env as Record<string, string>) },
    stderr: "ignore",
  });
  const client = new Client({ name: "pixelcheck-doctor", version: "1.0.0" });
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no handshake within ${timeoutMs / 1000} s`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([
      (async () => {
        await client.connect(transport);
        const { tools } = await client.listTools();
        return { version: client.getServerVersion()?.version ?? "unknown", tools: tools.length };
      })(),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}

/**
 * Ask the Models API whether `key` is accepted. Listing models costs
 * nothing. The error text the SDK raises carries no request headers, so
 * the key does not reach the report.
 */
async function verifyKeyProbe(key: string): Promise<KeyVerdict> {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const client = new Anthropic({ apiKey: key, maxRetries: 0, timeout: 5_000 });
  try {
    await client.models.list({ limit: 1 });
    return { kind: "accepted" };
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) return { kind: "rejected", status: 401 };
    if (err instanceof Anthropic.PermissionDeniedError) return { kind: "rejected", status: 403 };
    if (err instanceof Anthropic.APIConnectionTimeoutError) {
      return { kind: "unknown", reason: "timed out after 5 s" };
    }
    if (err instanceof Anthropic.APIConnectionError) {
      return { kind: "unknown", reason: "could not connect to the Anthropic API" };
    }
    if (err instanceof Anthropic.APIError) {
      return { kind: "unknown", reason: `the Anthropic API answered HTTP ${err.status ?? "?"}` };
    }
    return { kind: "unknown", reason: firstLine(err) };
  }
}

const DEFAULT_PROBES: DoctorProbes = {
  launchBrowser: launchBrowserProbe,
  mcpHandshake: () => mcpHandshakeProbe(),
  verifyKey: verifyKeyProbe,
  reachAnthropic: checkAnthropicReachable,
};

async function checkBrowserLaunch(probe: DoctorProbes["launchBrowser"]): Promise<DoctorCheck> {
  const started = Date.now();
  try {
    await probe();
    return {
      name: "Browser launch",
      status: "ok",
      message: `opened a page in ${Date.now() - started} ms`,
    };
  } catch (err) {
    return {
      name: "Browser launch",
      status: "fail",
      message: `failed: ${firstLine(err)}`,
      remedy: "Run `pixelcheck doctor --fix` or `pixelcheck install`, then retry.",
    };
  }
}

async function checkMcpHandshake(probe: DoctorProbes["mcpHandshake"]): Promise<DoctorCheck> {
  try {
    const { version, tools } = await probe();
    return {
      name: "MCP server handshake",
      status: "ok",
      message: `pixelcheck-mcp ${version} answered with ${tools} tools`,
    };
  } catch (err) {
    return {
      name: "MCP server handshake",
      status: "fail",
      message: `failed: ${firstLine(err)}`,
      remedy:
        "Run `pixelcheck-mcp --version` to see whether it starts; if not, reinstall with `npm install -g pixelcheck`.",
    };
  }
}

async function checkKeyAccepted(
  key: string,
  probe: DoctorProbes["verifyKey"],
): Promise<DoctorCheck> {
  const verdict = await probe(key);
  if (verdict.kind === "accepted") {
    return {
      name: "ANTHROPIC_API_KEY accepted",
      status: "ok",
      message: "the Anthropic API accepted the key",
    };
  }
  if (verdict.kind === "rejected") {
    return {
      name: "ANTHROPIC_API_KEY accepted",
      status: "fail",
      message:
        verdict.status === 401
          ? "rejected by the Anthropic API (HTTP 401: the key is invalid or revoked)"
          : "rejected by the Anthropic API (HTTP 403: the key lacks permission)",
      remedy:
        "Create a key at https://console.anthropic.com/settings/keys and set ANTHROPIC_API_KEY to it, " +
        "or unset it: the AI that calls PixelCheck then does the reviews.",
    };
  }
  return {
    name: "ANTHROPIC_API_KEY accepted",
    status: "warn",
    message: `could not verify: ${verdict.reason}`,
    remedy: "Check the network or proxy, or skip this check with --skip-network.",
  };
}

function checkDataDirWritable(): DoctorCheck {
  const dir = pixelcheckHome();
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, ".doctor-probe");
    fs.writeFileSync(probe, "ok");
    fs.unlinkSync(probe);
    return {
      name: "Data directory writable",
      status: "ok",
      message: dir,
    };
  } catch (err) {
    return {
      name: "Data directory writable",
      status: "fail",
      message: `${dir}: ${err instanceof Error ? err.message : String(err)}`,
      remedy:
        "Set PIXELCHECK_HOME to a writable path, or fix permissions on " + dir,
    };
  }
}

/** How deep under `reports/` to look: reports/mcp/<run>/<unit>/user-data. */
const PROFILE_SEARCH_DEPTH = 4;
/** Stop after this many folders, so a huge reports tree cannot stall doctor. */
const PROFILE_SEARCH_LIMIT = 5_000;

/**
 * Browser profiles left under `reports/`. Earlier versions kept the Chromium
 * profile of a scenario with `persistent_storage: true` in the unit's report
 * folder (it now lives in a private temporary folder and is deleted when the
 * unit ends), and a profile holds the cookies and saved sign-ins of the sites
 * it visited in a form any program that can read the folder can use. Returns
 * null when there are none, so a project without them sees no extra line.
 * Symbolic links are not followed.
 */
export function checkBrowserProfilesInReports(projectDir: string): DoctorCheck | null {
  const root = path.join(projectDir, "reports");
  const found: string[] = [];
  let visited = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > PROFILE_SEARCH_DEPTH || visited >= PROFILE_SEARCH_LIMIT) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || visited >= PROFILE_SEARCH_LIMIT) continue;
      visited++;
      const full = path.join(dir, entry.name);
      if (entry.name === "user-data") found.push(full);
      else walk(full, depth + 1);
    }
  };
  walk(root, 1);
  if (found.length === 0) return null;
  const shown = found.slice(0, 5).map((p) => path.relative(projectDir, p));
  const more = found.length > shown.length ? `, and ${found.length - shown.length} more` : "";
  return {
    name: "Browser profiles in reports/",
    status: "warn",
    message: `${found.length} found: ${shown.join(", ")}${more}`,
    remedy:
      "Left by earlier versions for scenarios with `persistent_storage: true`; profiles are now " +
      "deleted when the unit ends. A profile holds the cookies and saved sign-ins of the sites it " +
      "visited, readable by anything that can read the folder. Delete the ones you no longer need, " +
      "and keep reports/ out of version control.",
  };
}

/**
 * Free disk space at the data directory root. A typical 5-unit audit run
 * writes ~25-50 MB of artifacts (screenshots + DOM dumps + LLM responses).
 * Warn at < 500 MB free, fail at < 100 MB.
 */
function checkDiskSpace(): DoctorCheck {
  const dir = pixelcheckHome();
  // Ensure dir exists so statfs works. Defensive: not all platforms ship
  // a sync `statfs` API; node 18+ has fs.statfsSync but we wrap in
  // try/catch and degrade to "skip" so the check never fails the run
  // for an OS quirk.
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // Surfaced separately by checkDataDirWritable — not our concern here.
  }
  try {
    // statfsSync added in Node 18.15 — feature-detect in case of older runtime
    const statfsSync = (fs as unknown as { statfsSync?: (p: string) => { bavail: bigint; bsize: number } }).statfsSync;
    if (typeof statfsSync !== "function") {
      return {
        name: "Disk space",
        status: "skip",
        message: "fs.statfsSync unavailable on this Node build",
      };
    }
    const stat = statfsSync(dir);
    const freeBytes = Number(stat.bavail) * stat.bsize;
    const freeMb = Math.round(freeBytes / (1024 * 1024));
    if (freeMb < 100) {
      return {
        name: "Disk space",
        status: "fail",
        message: `${freeMb} MB free at ${dir} — below 100 MB minimum`,
        remedy:
          "Free disk space: clean reports/ + cache via `pixelcheck prune`, " +
          "or move PIXELCHECK_HOME to a larger volume.",
      };
    }
    if (freeMb < 500) {
      return {
        name: "Disk space",
        status: "warn",
        message: `${freeMb} MB free at ${dir} — below 500 MB recommended`,
        remedy:
          "A 5-unit audit can write ~25-50 MB. Consider freeing space.",
        detail: `Path: ${dir}`,
      };
    }
    return {
      name: "Disk space",
      status: "ok",
      message: freeMb >= 1024
        ? `${(freeMb / 1024).toFixed(1)} GB free at ${dir}`
        : `${freeMb} MB free at ${dir}`,
    };
  } catch (err) {
    return {
      name: "Disk space",
      status: "skip",
      message: `cannot stat ${dir}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Verify Playwright's Chromium binary is downloaded. Without this, the
 * first browser launch errors out with a long stack trace; the user has
 * to run `npx playwright install chromium` to fix it. Catching it in
 * doctor turns a 30-second debugging session into a 1-line remedy.
 */
/**
 * Where full Chromium lives, honouring `PLAYWRIGHT_BROWSERS_PATH`.
 *
 * Playwright resolves and caches `chromium.executablePath()` at first use, so
 * it ignores that variable if it is set later in the process. That matters
 * beyond tests: relocating the browser cache is Playwright's documented
 * mechanism, and this project's own air-gapped install guide tells people to
 * use it. Without this, `doctor` reported on a directory the audit would never
 * launch from, and disagreed with the headless-shell check right below — which
 * already resolves through `browsersRoot()`.
 *
 * When the cached path already sits under the resolved root, it is used as-is.
 * Otherwise the newest `chromium-<revision>` directory under that root is
 * probed, mirroring how `resolveHeadlessShell()` locates its own binary.
 */
function resolveFullChromium(cached: string | undefined): string | undefined {
  if (!cached) return cached;
  const root = browsersRoot();
  if (cached.startsWith(root)) return cached;

  let revisions: string[];
  try {
    revisions = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^chromium-\d+$/.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => Number(a.slice(9)) - Number(b.slice(9)));
  } catch {
    // Root does not exist yet — a fresh machine. Report the path Chromium
    // would occupy so the existence check below fails honestly.
    return path.join(root, "chromium", "chrome");
  }
  const newest = revisions.at(-1);
  if (!newest) return path.join(root, "chromium", "chrome");

  const token = cftPlatformToken() ?? `${process.platform}-${process.arch}`;
  const exeName = process.platform === "win32" ? "chrome.exe" : "chrome";
  return path.join(root, newest, `chrome-${token}`, exeName);
}

function checkChromiumBinary(): DoctorCheck {
  // Playwright's chromium download path follows a stable pattern:
  //   ~/Library/Caches/ms-playwright/chromium-* on macOS
  //   ~/.cache/ms-playwright/chromium-* on Linux
  //   %USERPROFILE%/AppData/Local/ms-playwright/chromium-* on Windows
  // (or PLAYWRIGHT_BROWSERS_PATH if set)
  // The cleanest check is to import playwright and look up its registered
  // executable path — this works regardless of platform / cache location.
  // Defensive: if playwright isn't installable for some reason we don't
  // want doctor to crash; fall back to "skip".
  try {
    type PlaywrightModule = { chromium: { executablePath?: () => string } };
    const playwright = esmRequire("playwright") as PlaywrightModule;
    const exe = resolveFullChromium(playwright.chromium.executablePath?.());
    if (!exe) {
      return {
        name: "Chromium binary",
        status: "warn",
        message: "Playwright did not return an executable path",
        remedy:
        "Only needed for `--headed` runs — headless audits use the " +
        "headless-shell. Install with `pixelcheck install --headed`.",
      };
    }
    if (!fs.existsSync(exe)) {
      // SKIP, not warn: full Chromium is only needed for `--headed` runs.
      // Every default (headless) audit uses the headless-shell, checked
      // separately below. Surfacing this as a warning made a correctly
      // headless-ready environment look not-fully-green and (pre-fix)
      // pointed users at a bare `npx playwright install chromium` that pulls
      // a DIFFERENT revision than we launch. `skip` keeps the report honest:
      // nothing is broken for the common path.
      return {
        name: "Chromium binary",
        status: "skip",
        message:
          "full Chromium not installed (only needed for `--headed` runs; " +
          "`pixelcheck install --headed` adds it)",
        detail: `Would launch from: ${exe}`,
      };
    }
    return {
      name: "Chromium binary",
      status: "ok",
      message: "Playwright Chromium found",
      detail: `Path: ${exe}`,
    };
  } catch (err) {
    return {
      name: "Chromium binary",
      status: "skip",
      message: `playwright module not loadable: ${err instanceof Error ? err.message : String(err)}`,
      remedy:
        "If a later `pixelcheck run` fails to launch a browser, run " +
        "`pixelcheck install` or `pixelcheck doctor --fix`.",
    };
  }
}

/**
 * Playwright's ffmpeg, which audits use to record video. Missing is a
 * warning, not a failure: audits run without video and say so.
 */
export function checkFfmpeg(): DoctorCheck {
  const info = resolveFfmpeg();
  if (!info) {
    return {
      name: "ffmpeg (audit video)",
      status: "skip",
      message: "playwright-core browsers.json not readable",
    };
  }
  if (info.present) {
    return {
      name: "ffmpeg (audit video)",
      status: "ok",
      message: `ffmpeg v${info.revision} found`,
      detail: `Path: ${info.executablePath}`,
    };
  }
  return {
    name: "ffmpeg (audit video)",
    status: "warn",
    message: info.archive
      ? "missing: audits run without video"
      : `no Playwright ffmpeg build for ${process.platform}/${process.arch}: audits run without video`,
    ...(info.archive ? { remedy: "Run `pixelcheck install` or `pixelcheck doctor --fix`." } : {}),
    detail: `Expected: ${info.executablePath}`,
  };
}

/**
 * Verify Playwright's *headless-shell* binary is downloaded. This is a
 * SEPARATE artifact from the full Chromium build checked above:
 * `chromium.launch({ headless: true })` — which every pixelcheck primitive
 * uses — runs `chromium_headless_shell-<rev>/.../chrome-headless-shell`, not
 * the full Chromium. Before this check, doctor could report "[OK] Chromium
 * binary" while `see`/`judge`/`act` still crashed at launch.
 *
 * The standard remedy (`npx playwright install chromium-headless-shell`) can
 * hang on some macOS hosts while extracting, so the remedy also points at
 * `pixelcheck doctor --fix`, which downloads + unpacks directly.
 */
function checkHeadlessShellBinary(): DoctorCheck {
  let info: ReturnType<typeof resolveHeadlessShell>;
  try {
    info = resolveHeadlessShell();
  } catch (err) {
    return {
      name: "Headless-shell binary",
      status: "skip",
      message: `could not resolve headless-shell path: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!info) {
    return {
      name: "Headless-shell binary",
      status: "skip",
      message: "playwright-core browsers.json not readable",
      remedy:
        "If `see`/`judge` later fail to launch, run " +
        "`pixelcheck doctor --fix` or `npx playwright install chromium-headless-shell`.",
    };
  }
  if (info.present) {
    return {
      name: "Headless-shell binary",
      status: "ok",
      message: `Chrome Headless Shell ${info.browserVersion || `v${info.revision}`} found`,
      detail: `Path: ${info.executablePath}`,
    };
  }
  // FAIL, not warn: every pixelcheck primitive launches
  // `chromium.launch({ headless: true })`, so a missing headless-shell means
  // `run` / `explore` / all MCP browser tools crash. Reporting this as a
  // non-blocking warning (with an "audits will work" summary) was the single
  // most misleading first-run signal — it told users everything was fine
  // right before the first launch threw. The remedy is one command.
  return {
    name: "Headless-shell binary",
    status: "fail",
    message: `missing: ${info.executablePath}`,
    detail: `Playwright headless-shell v${info.revision} (${info.browserVersion || "unknown version"})`,
    remedy:
      "Run `pixelcheck install` (or `pixelcheck doctor --fix`) to download it " +
      "directly — bypasses Playwright's extractor, which can hang on macOS.",
  };
}

/**
 * A browser that only a call that names it needs, so not having it is
 * neither a failure nor a warning, and --fix leaves it alone.
 */
function checkOtherBrowser(name: OtherBrowser): DoctorCheck {
  const label = `${BROWSER_TITLE[name]} binary`;
  const found = findBrowser(name);
  if (!found) return { name: label, status: "skip", message: "Playwright has no build of it for this system" };
  if (found.present) return { name: label, status: "ok", message: `${BROWSER_TITLE[name]} found`, detail: `Path: ${found.executablePath}` };
  return {
    name: label,
    status: "skip",
    message: `not installed (optional, for \`browser: "${name}"\`; \`pixelcheck install ${name}\` adds it)`,
    detail: `Would launch from: ${found.executablePath}`,
  };
}

/**
 * The optional natural-language component. Not having it is neither a failure
 * nor a warning: everything else works without it. A copy that cannot be
 * used, or that is not the one this release installs, is a warning.
 */
export async function checkAgentComponent(lookup?: AgentLookup): Promise<DoctorCheck> {
  const name = "Natural-language component (optional)";
  const result = await findAgentComponent(lookup);
  if (!result.found) {
    if (result.installed) {
      return {
        name,
        status: "warn",
        message: `there, but it cannot be used. ${result.problem}`,
        remedy: `Run \`${AGENT_INSTALL_COMMAND}\`.`,
      };
    }
    return {
      name,
      status: "skip",
      message:
        "not installed. Only natural-language steps (act, extract, observe) and audits a model does " +
        `need it; \`${AGENT_INSTALL_COMMAND}\` installs it`,
    };
  }
  const what = `Stagehand${result.version ? ` ${result.version}` : ""}`;
  const detail = result.dir ? `Path: ${result.dir}` : undefined;
  if (result.from === "pixelcheck" && !isShippedAgent(result.dir!)) {
    return {
      name,
      status: "warn",
      message: `${what}, installed by another release of PixelCheck with other package versions`,
      remedy: `Run \`${AGENT_INSTALL_COMMAND}\` to get the ones this release was tested with.`,
      detail,
    };
  }
  return { name, status: "ok", message: what, detail };
}

// ─────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────

/**
 * Run all doctor checks. Returns a structured report including aggregate
 * exit code. Does NOT print — caller controls output via {@link renderDoctorReport}.
 */
export async function runDoctor(
  opts: DoctorOptions = {},
): Promise<DoctorReport> {
  const projectDir = opts.projectDir ?? process.cwd();
  const probes: DoctorProbes = { ...DEFAULT_PROBES, ...opts.probes };
  const checks: DoctorCheck[] = [];
  const mcp = (c: DoctorCheck) => checks.push({ ...c, section: "mcp" });
  const audit = (c: DoctorCheck) => checks.push({ ...c, section: "audit" });

  // What the MCP page tools need.
  mcp(checkNodeVersion());
  mcp(checkPlatform());
  mcp(checkProxyConfig());
  mcp(checkDataDirWritable());
  mcp(checkDiskSpace());

  // What audits and model calls also need.
  const keyCheck = checkApiKey();
  audit(keyCheck);
  const below = fs.existsSync(path.join(projectDir, "config.yaml")) ? [] : projectsBelow(projectDir);
  const projectDirs = below.length > 0 ? below.map((d) => path.join(projectDir, d)) : [projectDir];
  audit(checkConfigYaml(projectDir, below));
  audit(checkScenariosDir(projectDirs));
  audit(checkPersonasDir(projectDirs));
  audit(await checkAgentComponent());
  const profiles = checkBrowserProfilesInReports(projectDir);
  if (profiles) audit(profiles);

  if (!opts.skipBrowser) {
    mcp(checkChromiumBinary());
    let headlessCheck = checkHeadlessShellBinary();
    // Self-heal: if --fix is set and the headless-shell binary is missing
    // (now a `fail`), download it directly (bypassing Playwright's extractor)
    // and re-check.
    if (opts.fix && headlessCheck.status === "fail") {
      const progress = opts.onFixProgress ?? (() => {});
      progress("Headless-shell missing — attempting self-heal...");
      const heal = await ensureHeadlessShell({ onProgress: progress });
      if (heal.status === "installed" || heal.status === "already-present") {
        headlessCheck = checkHeadlessShellBinary();
      } else {
        headlessCheck = {
          ...headlessCheck,
          message: `${headlessCheck.message} — self-heal ${heal.status}`,
          remedy: heal.message,
        };
      }
    } else if (opts.fix && headlessCheck.status === "ok") {
      // Found is not the same as usable: an install that stopped part-way
      // can leave an executable that cannot be run. Such a one is installed
      // again; one that starts is left alone and nothing is downloaded.
      const heal = await ensureHeadlessShell({
        onProgress: opts.onFixProgress ?? (() => {}),
        repair: true,
      });
      if (heal.status === "installed") {
        headlessCheck = checkHeadlessShellBinary();
      } else if (heal.status !== "already-present") {
        headlessCheck = {
          ...headlessCheck,
          status: "fail",
          message: `found but cannot be run — reinstall ${heal.status}`,
          remedy: heal.message,
        };
      }
    }
    mcp(headlessCheck);
    for (const name of OTHER_BROWSERS) mcp(checkOtherBrowser(name));
    if (opts.launchBrowser) {
      if (headlessCheck.status === "fail") {
        mcp({
          name: "Browser launch",
          status: "skip",
          message: "skipped: the headless-shell binary is missing or cannot be run",
        });
      } else {
        mcp(await checkBrowserLaunch(probes.launchBrowser));
      }
    }
    if (opts.mcpHandshake) {
      mcp(await checkMcpHandshake(probes.mcpHandshake));
    }
    let ffmpegCheck = checkFfmpeg();
    if (opts.fix && ffmpegCheck.status === "warn" && ffmpegCheck.remedy) {
      const progress = opts.onFixProgress ?? (() => {});
      progress("ffmpeg missing — installing it ...");
      const heal = await ensureFfmpeg({ onProgress: progress });
      ffmpegCheck =
        heal.status === "installed" || heal.status === "already-present"
          ? checkFfmpeg()
          : { ...ffmpegCheck, message: `${ffmpegCheck.message} — install ${heal.status}`, remedy: heal.message };
    }
    audit(ffmpegCheck);
  } else {
    mcp({
      name: "Chromium binary",
      status: "skip",
      message: "skipped (--skip-browser)",
    });
    mcp({
      name: "Headless-shell binary",
      status: "skip",
      message: "skipped (--skip-browser)",
    });
    audit({
      name: "ffmpeg (audit video)",
      status: "skip",
      message: "skipped (--skip-browser)",
    });
  }

  // Network. With a usable key, asking the Models API whether it is
  // accepted also proves the API is reachable; otherwise check reachability.
  const key = process.env.ANTHROPIC_API_KEY;
  const keyUsable = keyCheck.status === "ok" || (keyCheck.status === "warn" && key !== undefined && !looksLikePlaceholder(key));
  if (opts.skipNetwork) {
    audit({
      name: opts.verifyKey && keyUsable ? "ANTHROPIC_API_KEY accepted" : "api.anthropic.com reachable",
      status: "skip",
      message: "skipped (--skip-network)",
    });
  } else if (opts.verifyKey && keyUsable && key) {
    audit(await checkKeyAccepted(key, probes.verifyKey));
  } else {
    audit(await probes.reachAnthropic());
  }

  const exitCode: 0 | 1 = checks.some((c) => c.status === "fail") ? 1 : 0;
  return { checks, exitCode };
}

const STATUS_GLYPH: Record<CheckStatus, string> = {
  ok: "[OK]   ",
  warn: "[WARN] ",
  fail: "[FAIL] ",
  skip: "[SKIP] ",
};

/**
 * Render a DoctorReport as human-readable lines for terminal output.
 * Returns an array of strings (one per line) so the caller can log them
 * however they like (chalk colors / structured logging / etc).
 */
export function renderDoctorReport(
  report: DoctorReport,
  opts: { verbose?: boolean } = {},
): string[] {
  const lines: string[] = [];
  const renderCheck = (c: DoctorCheck) => {
    lines.push(`${STATUS_GLYPH[c.status]}${c.name}: ${c.message}`);
    if (opts.verbose && c.detail) {
      lines.push(`         ${c.detail}`);
    }
    if (c.status === "fail" || c.status === "warn") {
      if (c.remedy) {
        lines.push(`         → ${c.remedy}`);
      }
    }
  };
  // Checks without a section (a report built by hand) come first, as before.
  for (const c of report.checks) if (!c.section) renderCheck(c);
  for (const section of ["mcp", "audit"] as const) {
    const inSection = report.checks.filter((c) => c.section === section);
    if (inSection.length === 0) continue;
    if (lines.length > 0) lines.push("");
    lines.push(SECTION_TITLES[section]);
    for (const c of inSection) renderCheck(c);
    const failures = sectionFailures(inSection, section);
    if (failures > 0) lines.push(`  Not ready: ${failures} blocking failure(s).`);
    else if (section === "audit" && keyMissing(inSection)) lines.push("  Not ready: ANTHROPIC_API_KEY is not set.");
    else lines.push("  Ready.");
    if (section === "mcp" && failures === 0 && !browserStarted(inSection)) {
      lines.push("  Not checked: that the browser starts. `pixelcheck doctor` checks it.");
    }
  }

  const failCount = report.checks.filter((c) => c.status === "fail").length;
  const warnCount = report.checks.filter((c) => c.status === "warn").length;
  const started = browserStarted(report.checks);
  const readyFor = keyMissing(report.checks)
    ? `The MCP tools ${started ? "are ready" : "need no key"}, audits and reviews by your AI included; \`pixelcheck run\` needs ANTHROPIC_API_KEY for the steps a model does.`
    : started ? "`pixelcheck run` is ready." : "";
  lines.push("");
  if (failCount === 0 && warnCount === 0) {
    lines.push(`All checks passed. ${readyFor}`.trim());
  } else if (failCount === 0) {
    lines.push(`${warnCount} warning(s): review the remedies above. ${readyFor}`.trim());
  } else {
    lines.push(
      `${failCount} blocking failure(s); fix the [FAIL] items above before ` +
        "running an audit. For a missing browser, run `pixelcheck install`.",
    );
  }
  return lines;
}
