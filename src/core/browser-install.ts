/**
 * Headless-shell browser resolution + self-heal install.
 *
 * Why this exists (closes the "doctor says OK but `see` fails" gap):
 * pixelcheck's primitives launch Chromium with `headless: true`, which on
 * modern Playwright (>= 1.49) runs the *chromium-headless-shell* binary —
 * a SEPARATE download from the full Chromium build. `pixelcheck doctor`
 * historically only checked the full-Chromium executable, so it reported
 * "[OK] Chromium binary" while `see`/`judge`/`act` still crashed with
 * "Executable doesn't exist at .../chromium_headless_shell-<rev>/...".
 *
 * Worse, the canonical remedy — `npx playwright install chromium-headless-shell`
 * — downloads the archive fine but Playwright's bundled extractor can hang
 * indefinitely while unpacking the ~150 MB executable on some macOS hosts
 * (observed 2026-06: download SUCCESS, then frozen at 0% CPU on "extracting
 * archive"). This module provides a self-heal that bypasses Playwright's
 * extractor: it fetches the Chrome-for-Testing zip directly and unpacks it
 * with the system `unzip`/`tar`.
 *
 * Nothing here is on the hot path of an audit — it is only invoked by
 * `pixelcheck doctor` (detection) and `pixelcheck doctor --fix` (heal).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as https from "node:https";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { URL } from "node:url";
import { getLogger } from "./logger.js";
import { withFileLock } from "./file-lock.js";
import { createOwnedTempDir, markBrowserTempDirs } from "./temp-dir.js";
import { CallCancelledError, callSignal, throwIfCallCancelled } from "./call-scope.js";
import { closeOnCallCancel, killProcessGroup, launchMarkerArg } from "./browser/close-on-cancel.js";
import { guardLaunchArgs } from "./net-guard/launch-args.js";
import { windowsProgram } from "./windows-program.js";

const log = getLogger("browser-install");
const esmRequire = createRequire(import.meta.url);

/** Subset of the Playwright `browsers.json` registry entry we depend on. */
interface BrowsersJsonEntry {
  name: string;
  revision: string;
  browserVersion?: string;
}

export interface HeadlessShellInfo {
  /** Playwright browser revision, e.g. "1217". */
  revision: string;
  /** Chrome-for-Testing marketing version, e.g. "147.0.7727.15". */
  browserVersion: string;
  /**
   * Chrome-for-Testing platform token used in both the install dir name and
   * the download URL (e.g. "mac-arm64", "mac-x64", "linux64", "win64").
   * `null` when the current platform/arch has no known CfT headless-shell
   * build — detection still works, but auto-heal is unavailable.
   */
  platform: string | null;
  /** Directory Playwright extracts the browser into. */
  installDir: string;
  /** Absolute path to the chrome-headless-shell executable Playwright launches. */
  executablePath: string;
  /** Whether the executable currently exists on disk. */
  present: boolean;
}

/**
 * Map the running platform/arch to a Chrome-for-Testing platform token.
 * Returns `null` for platform/arch combinations CfT does not publish a
 * headless-shell build for (e.g. linux-arm64), so callers can degrade to
 * "[WARN] run `npx playwright install`" instead of guessing a bad URL.
 */
export function cftPlatformToken(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  if (platform === "darwin") {
    if (arch === "arm64") return "mac-arm64";
    if (arch === "x64") return "mac-x64";
    return null;
  }
  if (platform === "linux") {
    if (arch === "x64") return "linux64";
    return null;
  }
  if (platform === "win32") {
    if (arch === "x64") return "win64";
    if (arch === "ia32") return "win32";
    return null;
  }
  return null;
}

/** Read the chromium-headless-shell entry from Playwright's browsers.json. */
function readHeadlessShellEntry(): BrowsersJsonEntry | null {
  return readBrowsersJsonEntry("chromium-headless-shell");
}

/** Read one named entry from Playwright's browsers.json. */
function readBrowsersJsonEntry(name: string): BrowsersJsonEntry | null {
  try {
    // browsers.json is not exposed via package "exports"; resolve the package
    // entry and read the sibling file directly. Stable across PW versions.
    const pkgEntry = esmRequire.resolve("playwright-core");
    const browsersJsonPath = path.join(
      path.dirname(pkgEntry),
      "browsers.json",
    );
    const raw = fs.readFileSync(browsersJsonPath, "utf8");
    const parsed = JSON.parse(raw) as { browsers?: BrowsersJsonEntry[] };
    const entry = parsed.browsers?.find((b) => b.name === name);
    return entry ?? null;
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "browser-install: could not read playwright-core/browsers.json",
    );
    return null;
  }
}

/**
 * Locate the ms-playwright browser cache root.
 *
 * An explicit `PLAYWRIGHT_BROWSERS_PATH` is the authoritative override per
 * Playwright's contract, so it wins outright (the `"0"` sentinel means
 * "browsers live in node_modules" — defer to executablePath() for that).
 * Checking it FIRST also keeps the resolution honest within a single
 * process: `pw.chromium.executablePath()` is resolved + cached by Playwright
 * at first use, so it would otherwise ignore a later env change (the source
 * of a doctor test-isolation flake). When the env var is unset we derive the
 * root from the full-Chromium executable path Playwright resolves (honors the
 * node_modules layout); failing that, the documented per-OS default.
 */
export function browsersRoot(): string {
  const envPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (envPath && envPath !== "0") return envPath;
  try {
    const pw = esmRequire("playwright") as {
      chromium: { executablePath?: () => string };
    };
    const exe = pw.chromium.executablePath?.();
    if (exe) {
      const m = exe.match(/^(.*)[/\\]chromium-\d+[/\\]/);
      if (m && m[1]) return m[1];
    }
  } catch {
    // fall through to per-OS default
  }
  const home = os.homedir();
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Caches", "ms-playwright");
  }
  if (process.platform === "win32") {
    return path.join(
      process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"),
      "ms-playwright",
    );
  }
  return path.join(home, ".cache", "ms-playwright");
}

/**
 * Resolve everything we know about the headless-shell binary the current
 * Playwright expects: revision, version, on-disk path, and whether it exists.
 * Returns `null` only when browsers.json cannot be read at all.
 */
export function resolveHeadlessShell(): HeadlessShellInfo | null {
  const entry = readHeadlessShellEntry();
  if (!entry) return null;
  const revision = entry.revision;
  const browserVersion = entry.browserVersion ?? "";
  const platform = cftPlatformToken();
  const root = browsersRoot();
  const installDir = path.join(root, `chromium_headless_shell-${revision}`);
  // The subdir name mirrors the CfT platform token; the full-Chromium dir
  // uses the same token (chrome-<token>), so when platform is unknown we
  // still produce a best-effort path for the existence check.
  const token = platform ?? `${process.platform}-${process.arch}`;
  const exeName =
    process.platform === "win32"
      ? "chrome-headless-shell.exe"
      : "chrome-headless-shell";
  const executablePath = path.join(
    installDir,
    `chrome-headless-shell-${token}`,
    exeName,
  );
  return {
    revision,
    browserVersion,
    platform,
    installDir,
    executablePath,
    present: fs.existsSync(executablePath),
  };
}

/**
 * Hosts the browser binary may be downloaded from. The CfT headless-shell URL
 * starts at `cdn.playwright.dev` and legitimately 307-redirects to the
 * Chrome-for-Testing Google Cloud Storage bucket; the Microsoft host is
 * Playwright's official mirror. Any redirect off this allowlist (e.g. a
 * compromised/poisoned CDN pointing at an attacker host) is refused so we never
 * unpack + execute a binary fetched from an untrusted origin.
 *
 * NOTE on integrity: the upstream CfT/Playwright CDNs do not publish per-file
 * cryptographic hashes that we could pin against, so we cannot do a true
 * checksum verification here. The guarantee is therefore "HTTPS + pinned
 * trusted origin + no third-party redirect + expected-size check" — the same
 * trust model Playwright's own installer relies on.
 */
const TRUSTED_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  "cdn.playwright.dev",
  "storage.googleapis.com",
  "playwright.download.prss.microsoft.com",
]);

export function assertTrustedDownloadUrl(rawUrl: string): URL {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error(`refusing browser download: malformed URL ${rawUrl}`);
  }
  if (u.protocol !== "https:") {
    throw new Error(
      `refusing browser download over insecure ${u.protocol} (${u.host}) — HTTPS required`,
    );
  }
  if (!TRUSTED_DOWNLOAD_HOSTS.has(u.hostname)) {
    throw new Error(
      `refusing browser download from untrusted host "${u.hostname}". ` +
        `Allowed: ${[...TRUSTED_DOWNLOAD_HOSTS].join(", ")}. ` +
        "If a redirect led here, the download origin may be compromised.",
    );
  }
  return u;
}

/**
 * Follow redirects and stream a URL to a destination file. Every hop (initial
 * URL + each redirect target) is validated against {@link assertTrustedDownloadUrl}
 * so the streamed-and-later-executed payload can only come from a pinned,
 * HTTPS, trusted origin. Verifies the byte count against Content-Length when the
 * server provides it. A connection that sends nothing for
 * {@link DOWNLOAD_IDLE_MS} fails the download, as in Playwright's own
 * installer, so a stalled download does not hold the install lock for good.
 */
const DOWNLOAD_IDLE_MS = 30_000;

function downloadToFile(url: string, dest: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const visit = (current: string, redirectsLeft: number): void => {
      let validated: URL;
      try {
        validated = assertTrustedDownloadUrl(current);
      } catch (err) {
        reject(err);
        return;
      }
      const req = https.get(validated, { timeout: DOWNLOAD_IDLE_MS }, (res) => {
        const status = res.statusCode ?? 0;
        if (
          status >= 300 &&
          status < 400 &&
          res.headers.location &&
          redirectsLeft > 0
        ) {
          res.resume();
          // Resolve relative redirects against the current (already-trusted)
          // URL; the next hop is re-validated at the top of visit().
          const next = new URL(res.headers.location, current).toString();
          visit(next, redirectsLeft - 1);
          return;
        }
        if (status !== 200) {
          res.resume();
          reject(
            new Error(`download failed: HTTP ${status} for ${current}`),
          );
          return;
        }
        const expected = Number(res.headers["content-length"]) || 0;
        let written = 0;
        res.on("data", (chunk: Buffer) => {
          written += chunk.length;
        });
        const out = fs.createWriteStream(dest);
        res.pipe(out);
        out.on("finish", () =>
          out.close(() => {
            if (expected > 0 && written !== expected) {
              reject(
                new Error(
                  `download size mismatch: expected ${expected} bytes, got ${written} (possible truncation/tampering)`,
                ),
              );
              return;
            }
            resolve();
          }),
        );
        out.on("error", reject);
        // A stalled body destroys the response; close the file so it can be removed.
        res.on("error", (err) => {
          out.destroy();
          reject(err);
        });
      });
      req.on("timeout", () => {
        const stalled = new Error(`download stalled: no data for ${DOWNLOAD_IDLE_MS / 1000} s from ${validated.host}`);
        reject(stalled);
        req.destroy(stalled);
      });
      req.on("error", reject);
    };
    visit(url, 5);
  });
}

/**
 * The commands that can unpack a zip on `platform`, in the order to try.
 *
 * Linux ships `unzip`, and its GNU `tar` cannot read zips; macOS ships both,
 * its `tar` being bsdtar, which can. Windows ships bsdtar as `tar.exe` and is
 * asked for it by its full path: in Git Bash, `unzip` and `tar` are Git's
 * own, which do not read a Windows path or a zip.
 */
export function unzipCommands(
  platform: NodeJS.Platform,
  zipPath: string,
  destDir: string,
): Array<{ cmd: string; args: string[] }> {
  const tarArgs = ["-xf", zipPath, "-C", destDir];
  return [
    ...(platform === "win32" ? [{ cmd: windowsProgram("tar.exe"), args: tarArgs }] : []),
    { cmd: "unzip", args: ["-o", "-q", zipPath, "-d", destDir] },
    { cmd: "tar", args: tarArgs },
  ];
}

/**
 * Extract a zip into a directory using the system archiver. If none works we
 * throw an actionable error rather than leaving a half-extracted dir.
 *
 * Zip-slip: `unzip` skips `../` entries by default and bsdtar refuses absolute /
 * traversal paths; combined with the pinned trusted download origin
 * ({@link assertTrustedDownloadUrl}) the archive content is from Chrome-for-Testing,
 * not attacker-controlled, so path-traversal is not a reachable vector here.
 */
function extractZip(zipPath: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  const attempts = unzipCommands(process.platform, zipPath, destDir);
  const errors: string[] = [];
  for (const { cmd, args } of attempts) {
    try {
      execFileSync(cmd, args, { stdio: "ignore", windowsHide: true });
      return;
    } catch (err) {
      errors.push(`${cmd}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(
    `could not extract ${zipPath}: no working archiver found (${errors.join("; ")}). ` +
      "Install `unzip` (Linux) or ensure `tar`/bsdtar is on PATH.",
  );
}

export interface HealResult {
  status: "already-present" | "installed" | "unsupported" | "error";
  message: string;
  executablePath?: string;
}

// ── one install at a time ────────────────────────────────────────
//
// An MCP client may send several tool calls at once, and each open client
// session runs its own MCP server. On a machine without the browser, every
// one of those calls used to start its own download into the same temp file
// and unpack into the same folder; the first to finish deleted the zip the
// others were still reading. Now every install, in this process or another,
// first takes a lock file next to the install folder, and looks again once it
// has it: a caller that waited finds the install done and downloads nothing.

/**
 * A download can take many minutes on a slow connection. The holder rewrites
 * the lock's timestamp every 30 s while it works, so a lock is judged
 * abandoned only when nothing has refreshed it for 5 minutes (unpacking
 * blocks the event loop for seconds, not minutes). A lock whose process has
 * exited is taken over at once.
 */
const INSTALL_LOCK_WAIT_MS = 10 * 60_000;
const INSTALL_LOCK_STALE_MS = 5 * 60_000;
const INSTALL_LOCK_REFRESH_MS = 30_000;

/** Run `install` while holding the lock for `installDir`, shared by every process. */
function withInstallLock(
  installDir: string,
  install: () => Promise<HealResult>,
): Promise<HealResult> {
  return withFileLock(`${installDir}.lock`, install, {
    timeoutMs: INSTALL_LOCK_WAIT_MS,
    staleAfterMs: INSTALL_LOCK_STALE_MS,
    refreshMs: INSTALL_LOCK_REFRESH_MS,
    maxBackoffMs: 500,
  });
}

// ── an executable that is there but cannot be run ────────────────

/**
 * macOS's errors for a file that is not a program it can run (EBADEXEC,
 * EBADARCH, EBADMACHO). Node has no names for them, only these numbers.
 */
const DARWIN_BAD_EXECUTABLE_ERRNOS: ReadonlySet<number> = new Set([-85, -86, -88]);

/** Whether a failure to start `executablePath` is the file's own fault. */
function isUnrunnableFileError(err: NodeJS.ErrnoException, executablePath: string): boolean {
  // Not a program this system can run. EFTYPE is how Windows says it.
  if (err.code === "ENOEXEC" || err.code === "EFTYPE") return true;
  // Not found: the file's fault when the file itself is gone, as it is while
  // another repair has moved the folder aside. A script whose interpreter is
  // missing gets the same error while the file is still there.
  if (err.code === "ENOENT") return !fs.existsSync(executablePath);
  if (process.platform === "darwin" && err.errno !== undefined && DARWIN_BAD_EXECUTABLE_ERRNOS.has(err.errno)) {
    return true;
  }
  // Refused: the file's fault only when it has no permission to run at all,
  // as an unpack that stopped before setting it leaves it. A folder the
  // system will not run programs from refuses an executable that has it.
  if (err.code === "EACCES" && process.platform !== "win32") {
    try {
      return (fs.statSync(executablePath).mode & 0o111) === 0;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Why the executable at `executablePath` cannot be run, when the file
 * itself is the reason: it is not a program this system can run (cut
 * short, damaged, or built for another system), it has no permission to
 * run, or it is gone. Null when it starts, whatever it does next, and for
 * any other failure, such as a missing system library: installing the
 * browser again changes neither. The program is started with `--version`
 * and stopped as soon as it has started.
 */
export function unrunnableExecutableReason(executablePath: string): Promise<string | null> {
  return new Promise((resolve) => {
    const judge = (err: NodeJS.ErrnoException): void => {
      resolve(isUnrunnableFileError(err, executablePath) ? (err.code ?? `errno ${err.errno}`) : null);
    };
    let child: ChildProcess;
    try {
      child = spawn(executablePath, ["--version"], { stdio: "ignore" });
    } catch (err) {
      // Node throws at once for most of these; EACCES arrives as an event.
      judge(err as NodeJS.ErrnoException);
      return;
    }
    child.once("error", judge);
    child.once("spawn", () => {
      child.kill("SIGKILL");
      resolve(null);
    });
  });
}

/**
 * Rename a folder. On Windows a virus scanner can hold files that were
 * just written for a moment, so a refused rename is tried again there,
 * for up to about 7 seconds.
 */
export async function renameFolder(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const busy = code === "EPERM" || code === "EACCES" || code === "EBUSY";
      if (process.platform !== "win32" || !busy || attempt >= 8) throw err;
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
    }
  }
}

/**
 * Self-heal a missing headless-shell binary by downloading the
 * Chrome-for-Testing zip and unpacking it with the system archiver —
 * bypassing Playwright's bundled extractor (which can hang on some macOS
 * hosts). No-op when the binary already exists, unless `repair` is set and
 * the binary cannot be run (see {@link unrunnableExecutableReason}): then
 * it is installed again. `pixelcheck install` and `doctor --fix` repair;
 * the install on launch does not.
 *
 * The archive is unpacked next to the install folder and renamed into
 * place, so an install that stops part-way (a full disk, a crash) leaves
 * no executable that looks installed.
 *
 * `onProgress` receives human-readable status lines for the CLI to print.
 */
export async function ensureHeadlessShell(opts: {
  onProgress?: (line: string) => void;
  repair?: boolean;
} = {}): Promise<HealResult> {
  const progress = opts.onProgress ?? (() => {});
  const repair = opts.repair === true;
  const info = resolveHeadlessShell();
  if (!info) {
    return {
      status: "error",
      message:
        "Could not read Playwright's browsers.json — run `npx playwright install chromium-headless-shell` manually.",
    };
  }
  if (info.present) {
    const reason = repair ? await unrunnableExecutableReason(info.executablePath) : null;
    if (!reason) {
      return {
        status: "already-present",
        message: `headless-shell already installed at ${info.executablePath}`,
        executablePath: info.executablePath,
      };
    }
    progress(`The installed Chrome Headless Shell cannot be run (${reason}); installing it again ...`);
  }
  if (!info.platform || !info.browserVersion) {
    return {
      status: "unsupported",
      message:
        `No known Chrome-for-Testing headless-shell build for ${process.platform}/${process.arch}. ` +
        "Run `npx playwright install chromium-headless-shell` instead.",
    };
  }
  const platform = info.platform;
  try {
    return await withInstallLock(info.installDir, () =>
      installHeadlessShell(info, platform, progress, repair),
    );
  } catch (err) {
    // Only the lock can throw here: waiting for another install timed out.
    return {
      status: "error",
      message: `self-heal failed: ${err instanceof Error ? err.message : String(err)}. ` +
        "Fallback: `npx playwright install chromium-headless-shell`.",
    };
  }
}

/**
 * A new folder for one download, with a random name and open to this user
 * only. A fixed name in the shared temporary folder could be created first
 * by another account on the machine, which could then swap the archive
 * between the download and the extraction.
 */
function privateDownloadDir(): string {
  return createOwnedTempDir("pixelcheck-download-");
}

/**
 * Download and unpack the headless shell. Runs with the install lock held.
 * With `repair`, an executable that is there but cannot be run is replaced.
 */
async function installHeadlessShell(
  info: HeadlessShellInfo,
  platform: string,
  progress: (line: string) => void,
  repair: boolean,
): Promise<HealResult> {
  // Another process may have installed (or repaired) it while this one
  // waited for the lock.
  if (
    fs.existsSync(info.executablePath) &&
    !(repair && (await unrunnableExecutableReason(info.executablePath)))
  ) {
    return {
      status: "already-present",
      message: `headless-shell already installed at ${info.executablePath}`,
      executablePath: info.executablePath,
    };
  }
  const url =
    `https://cdn.playwright.dev/builds/cft/${info.browserVersion}/` +
    `${platform}/chrome-headless-shell-${platform}.zip`;
  const staging = `${info.installDir}.partial-${process.pid}`;
  const replaced = `${info.installDir}.replaced-${process.pid}`;
  // Set when the old folder could not be put back: it is then kept.
  let keepReplaced = false;
  let tmpDir: string | undefined;
  try {
    tmpDir = privateDownloadDir();
    const tmpZip = path.join(tmpDir, `chrome-headless-shell-${info.revision}.zip`);
    progress(
      `Downloading Chrome Headless Shell ${info.browserVersion} (v${info.revision}) ...`,
    );
    log.info({ url, dest: tmpZip }, "browser-install: downloading headless-shell");
    await downloadToFile(url, tmpZip);

    progress("Extracting (bypassing Playwright's extractor) ...");
    fs.rmSync(staging, { recursive: true, force: true });
    extractZip(tmpZip, staging);
    const relExe = path.relative(info.installDir, info.executablePath);
    const stagedExe = path.join(staging, relExe);
    if (!fs.existsSync(stagedExe)) {
      return { status: "error", message: `the headless-shell archive did not contain ${relExe}` };
    }
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(stagedExe, 0o755);
      } catch {
        // best-effort; unzip usually preserves the mode
      }
    }

    // The unpacked folder becomes the install folder in one rename, so the
    // executable appears complete or not at all. A folder already there has
    // no executable that can run (none, or one that cannot be run): it is
    // moved aside and removed below once the new one is in place.
    let movedAside = false;
    if (fs.existsSync(info.installDir)) {
      fs.rmSync(replaced, { recursive: true, force: true });
      await renameFolder(info.installDir, replaced);
      movedAside = true;
    }
    try {
      await renameFolder(staging, info.installDir);
    } catch (err) {
      // The new folder could not be put in place: put the old one back, so
      // a failed install leaves the folder as it found it.
      if (movedAside) {
        try {
          await renameFolder(replaced, info.installDir);
        } catch {
          keepReplaced = true;
          throw new Error(
            `${err instanceof Error ? err.message : String(err)}; the folder that was there is at ${replaced}`,
            { cause: err },
          );
        }
      }
      throw err;
    }
    progress(`Installed: ${info.executablePath}`);
    return {
      status: "installed",
      message: `headless-shell ${info.browserVersion} installed at ${info.executablePath}`,
      executablePath: info.executablePath,
    };
  } catch (err) {
    return {
      status: "error",
      message: `self-heal failed: ${err instanceof Error ? err.message : String(err)}. ` +
        "Fallback: `npx playwright install chromium-headless-shell`.",
    };
  } finally {
    for (const leftover of [tmpDir, staging, keepReplaced ? undefined : replaced]) {
      try {
        if (leftover) fs.rmSync(leftover, { recursive: true, force: true });
      } catch {
        // ignore cleanup failures
      }
    }
  }
}

// ── ffmpeg (video recording) ─────────────────────────────────────

/**
 * Playwright records video with its own ffmpeg build, a separate download
 * from the browsers. Without it, opening a page in a context that records
 * video fails ("Executable doesn't exist at .../ffmpeg-<rev>/ffmpeg-mac").
 * The audit path records video, so a machine that has only the headless
 * shell (what the install script used to fetch) could not run an audit.
 */
export interface FfmpegInfo {
  /** Playwright's ffmpeg revision, e.g. "1013". */
  revision: string;
  /** Archive name for this platform, or null when Playwright publishes none. */
  archive: string | null;
  /** Directory Playwright looks in: <browsers root>/ffmpeg-<revision>. */
  installDir: string;
  /** The executable Playwright runs. */
  executablePath: string;
  /** Whether the executable is on disk. */
  present: boolean;
}

/** Archive and executable names Playwright uses for ffmpeg, per platform. */
export function ffmpegNames(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): { archive: string | null; executable: string } {
  if (platform === "darwin") {
    return { archive: arch === "arm64" ? "ffmpeg-mac-arm64.zip" : arch === "x64" ? "ffmpeg-mac.zip" : null, executable: "ffmpeg-mac" };
  }
  if (platform === "linux") {
    return { archive: arch === "arm64" ? "ffmpeg-linux-arm64.zip" : arch === "x64" ? "ffmpeg-linux.zip" : null, executable: "ffmpeg-linux" };
  }
  if (platform === "win32") {
    return { archive: arch === "x64" ? "ffmpeg-win64.zip" : null, executable: "ffmpeg-win64.exe" };
  }
  return { archive: null, executable: "ffmpeg" };
}

/**
 * Where Playwright's ffmpeg lives and whether it is there. Null when
 * browsers.json cannot be read, in which case callers keep recording video
 * as before and let Playwright report what is missing.
 */
export function resolveFfmpeg(): FfmpegInfo | null {
  const entry = readBrowsersJsonEntry("ffmpeg");
  if (!entry) return null;
  const { archive, executable } = ffmpegNames();
  const installDir = path.join(browsersRoot(), `ffmpeg-${entry.revision}`);
  const executablePath = path.join(installDir, executable);
  return {
    revision: entry.revision,
    archive,
    installDir,
    executablePath,
    present: fs.existsSync(executablePath),
  };
}

/** Playwright's download mirrors for its own builds, in the order it tries them. */
const PLAYWRIGHT_BUILD_MIRRORS = [
  "https://cdn.playwright.dev/dbazure/download/playwright",
  "https://playwright.download.prss.microsoft.com/dbazure/download/playwright",
  "https://cdn.playwright.dev",
] as const;

/**
 * Download Playwright's ffmpeg when it is missing. Same trust model as the
 * headless shell: HTTPS, the pinned hosts in {@link assertTrustedDownloadUrl}
 * on every hop, and a size check. The archive is unpacked next to the final
 * directory and the executable is moved into place, so an interrupted run
 * never leaves one that looks installed.
 */
export async function ensureFfmpeg(opts: {
  onProgress?: (line: string) => void;
} = {}): Promise<HealResult> {
  const progress = opts.onProgress ?? (() => {});
  const info = resolveFfmpeg();
  if (!info) {
    return {
      status: "error",
      message: "Could not read Playwright's browsers.json — run `npx playwright install ffmpeg` manually.",
    };
  }
  if (info.present) {
    return {
      status: "already-present",
      message: `ffmpeg already installed at ${info.executablePath}`,
      executablePath: info.executablePath,
    };
  }
  if (!info.archive) {
    return {
      status: "unsupported",
      message:
        `Playwright publishes no ffmpeg build for ${process.platform}/${process.arch}; ` +
        "audits run without video.",
    };
  }
  const archive = info.archive;
  try {
    return await withInstallLock(info.installDir, () => installFfmpeg(info, archive, progress));
  } catch (err) {
    // Only the lock can throw here: waiting for another install timed out.
    return {
      status: "error",
      message: `ffmpeg install failed: ${err instanceof Error ? err.message : String(err)}. ` +
        "Fallback: `npx playwright install ffmpeg`.",
    };
  }
}

/** Download and unpack ffmpeg. Runs with the install lock held. */
async function installFfmpeg(
  info: FfmpegInfo,
  archive: string,
  progress: (line: string) => void,
): Promise<HealResult> {
  // Another process may have installed it while this one waited for the lock.
  if (fs.existsSync(info.executablePath)) {
    return {
      status: "already-present",
      message: `ffmpeg already installed at ${info.executablePath}`,
      executablePath: info.executablePath,
    };
  }
  const staging = `${info.installDir}.partial-${process.pid}`;
  const errors: string[] = [];
  let tmpDir: string | undefined;
  try {
    tmpDir = privateDownloadDir();
    const tmpZip = path.join(tmpDir, `ffmpeg-${info.revision}.zip`);
    progress(`Downloading ffmpeg for video recording (v${info.revision}) ...`);
    let downloaded = false;
    for (const mirror of PLAYWRIGHT_BUILD_MIRRORS) {
      const url = `${mirror}/builds/ffmpeg/${info.revision}/${archive}`;
      try {
        log.info({ url, dest: tmpZip }, "browser-install: downloading ffmpeg");
        await downloadToFile(url, tmpZip);
        downloaded = true;
        break;
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    if (!downloaded) {
      return {
        status: "error",
        message: `ffmpeg download failed: ${errors.join("; ")}. Fallback: \`npx playwright install ffmpeg\`.`,
      };
    }
    fs.rmSync(staging, { recursive: true, force: true });
    extractZip(tmpZip, staging);
    const staged = path.join(staging, path.basename(info.executablePath));
    if (!fs.existsSync(staged)) {
      return { status: "error", message: `the ffmpeg archive did not contain ${path.basename(info.executablePath)}` };
    }
    if (process.platform !== "win32") fs.chmodSync(staged, 0o755);
    // One file, renamed within the same directory tree: it appears complete
    // or not at all, and a directory Playwright left half-installed is fine.
    fs.mkdirSync(info.installDir, { recursive: true });
    fs.renameSync(staged, info.executablePath);
    progress(`Installed: ${info.executablePath}`);
    return {
      status: "installed",
      message: `ffmpeg ${info.revision} installed at ${info.executablePath}`,
      executablePath: info.executablePath,
    };
  } catch (err) {
    return {
      status: "error",
      message: `ffmpeg install failed: ${err instanceof Error ? err.message : String(err)}. ` +
        "Fallback: `npx playwright install ffmpeg`.",
    };
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** The warning an audit carries when it ran without video. */
export const NO_VIDEO_WARNING =
  "Video was not recorded: ffmpeg is missing. Run `pixelcheck install` to add it.";

/**
 * The warning for this machine. Where Playwright publishes no ffmpeg build
 * (`archive` is null), `pixelcheck install` downloads nothing, so the
 * warning says so instead of pointing at it.
 */
export function noVideoWarning(
  info: Pick<FfmpegInfo, "archive">,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  return info.archive
    ? NO_VIDEO_WARNING
    : `Video was not recorded: Playwright publishes no ffmpeg build for ${platform}/${arch}.`;
}

/**
 * Does this launch error mean the browser executable is absent (vs. a real
 * runtime fault we should not paper over)?
 *
 * Playwright's message is stable across versions:
 *   "browserType.launch: Executable doesn't exist at <path>"
 * followed by the "Please run the following command to download new
 * browsers: npx playwright install" banner, which is matched too so a
 * reworded first line still trips it.
 *
 * The executable's name is no sign of anything: Playwright puts its path in
 * every launch error, including a browser that crashed or hung on start.
 * Taking those for a missing browser ran the launch a second time, so a
 * hung launch waited out Playwright's launch timeout twice. Nor is
 * `playwright install-deps`, which Playwright suggests when the system
 * lacks libraries the browser needs: installing the browser again does not
 * add them.
 */
export function isMissingBrowserBinaryError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Executable doesn't exist/i.test(msg) || /playwright install(?!-deps)/i.test(msg);
}

/**
 * Test seam: lets unit tests inject a fake heal so the retry path can be
 * exercised without real network egress. Production code never sets this.
 */
let _healOverrideForTests: typeof ensureHeadlessShell | null = null;
export function _setEnsureHeadlessShellForTests(
  fn: typeof ensureHeadlessShell | null,
): void {
  _healOverrideForTests = fn;
}

/** How often a cancelled launch looks again for the browser to kill. */
const KILL_RETRY_MS = 100;

/**
 * Launch a browser with one-shot self-heal.
 *
 * If the first attempt throws a "browser executable missing" error, download
 * the headless-shell directly (bypassing Playwright's extractor, which can
 * hang on some macOS hosts) and retry exactly once. Any OTHER error, such as
 * a browser that crashes or hangs on start, is thrown at once without a
 * second launch; a failure of the retry is thrown too. Neither is masked.
 *
 * This closes the worst first-run papercut: `pixelcheck explore` / `run` and
 * every MCP primitive launch `chromium.launch({ headless: true })`, which on
 * a fresh machine crashes because the headless-shell was never downloaded.
 * Wrapping the launch makes those paths self-correct without the user first
 * having to discover `pixelcheck doctor --fix`.
 *
 * Headed launches (full Chromium) are NOT auto-healed here — that binary is
 * only needed for `--headed` runs. Pass `headless: false` (or let the
 * missing path show it) and the error says to run
 * `pixelcheck install --headed` instead of repeating Playwright's banner,
 * whose `npx playwright install` can fetch a build that does not match.
 *
 * Inside a tool call (see `call-scope.ts`) the browser is also tied to the
 * call: none is launched once the call is cancelled, one still starting
 * when it is has its process group killed (so a launch that hangs does not
 * keep Chromium until Playwright's launch timeout), and one already
 * launched is closed the moment it is. `launch` receives extra Chromium
 * arguments to add (a switch that lets the browser's process be found and
 * killed); a launch that ignores them still gets the close.
 */
export async function launchWithBrowserAutoInstall<T>(
  launch: (extraArgs: string[]) => Promise<T>,
  opts: { onProgress?: (line: string) => void; headless?: boolean } = {},
): Promise<T> {
  throwIfCallCancelled();
  const signal = callSignal();
  const marker = signal ? launchMarkerArg() : undefined;
  const extraArgs = [...(marker ? [marker] : []), ...guardLaunchArgs()];
  // Cancelled while Chromium is still starting: kill it, so the pending
  // launch fails now. The browser may not have been spawned yet when the
  // cancel lands, so look again every 100 ms until it is killed or the
  // launch has settled. Windows has no process groups; there the browser
  // is closed once the launch returns.
  let starting = true;
  const killWhileStarting = (): void => {
    if (!marker || process.platform === "win32") return;
    void (async () => {
      while (starting) {
        if (await killProcessGroup(marker)) return;
        await new Promise((resolve) => setTimeout(resolve, KILL_RETRY_MS));
      }
    })();
  };
  signal?.addEventListener("abort", killWhileStarting, { once: true });
  let launched: T;
  try {
    // Checked again before the retry that follows an install.
    launched = await launchHealing(() => {
      throwIfCallCancelled();
      return launch(extraArgs);
    }, opts);
  } catch (err) {
    if (signal?.aborted) throw new CallCancelledError(signal.reason);
    throw err;
  } finally {
    starting = false;
    signal?.removeEventListener("abort", killWhileStarting);
  }
  markBrowserTempDirs(launched);
  return closeOnCallCancel(launched, marker);
}

async function launchHealing<T>(
  launch: () => Promise<T>,
  opts: { onProgress?: (line: string) => void; headless?: boolean },
): Promise<T> {
  try {
    return await launch();
  } catch (err) {
    if (!isMissingBrowserBinaryError(err)) throw err;
    // A headed launch needs full Chromium, which the headless-shell heal
    // does not provide. Say how to get it instead of healing the wrong one.
    if (opts.headless === false || isMissingFullChromium(err)) {
      throw new Error(`${MISSING_HEADED_BROWSER}\n${launchDetail(err)}`, { cause: err });
    }
    const progress =
      opts.onProgress ??
      ((line: string) => log.info({}, `browser-install: ${line}`));
    progress(
      "Browser binary missing — auto-installing Chrome Headless Shell (one-time) ...",
    );
    const heal = await (_healOverrideForTests ?? ensureHeadlessShell)({
      onProgress: progress,
    });
    if (heal.status !== "installed" && heal.status !== "already-present") {
      // Self-heal could not help (unsupported platform, download failure).
      // The original error stays as `cause`; its text is not repeated,
      // because Playwright's banner recommends `npx playwright install`,
      // which can fetch a build that does not match this package.
      // The first line stays short and says what to do; the install error
      // and the launch error follow on their own lines.
      throw new Error(
        `${MISSING_BROWSER_HEAL_FAILED}\nInstall error: ${clip(healReason(heal), 300)}\n` +
          launchDetail(err),
        { cause: err },
      );
    }
    return await launch();
  }
}

/** The first line when the browser is missing and installing it failed. */
export const MISSING_BROWSER_HEAL_FAILED =
  "The browser is not installed and installing it failed. Call the doctor tool " +
  "with fix: true, or run `pixelcheck install` in a terminal, then retry.";

/** The reply when a headed launch finds no full Chromium. */
export const MISSING_HEADED_BROWSER =
  "The visible browser (full Chromium) is not installed. Ask the user to run " +
  "`pixelcheck install --headed` in a terminal, or retry with headless: true.";

/** True when the missing executable is Playwright's full Chromium build
 *  (`…/chromium-1234/…`), not the headless shell (`…/chromium_headless_shell-1234/…`). */
function isMissingFullChromium(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const at = /Executable doesn't exist at ([^\n]+)/.exec(msg)?.[1];
  return at !== undefined && /[\\/]chromium-\d+[\\/]/.test(at);
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** The launch error's first line, for a `Detail:` line. */
function launchDetail(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  // eslint-disable-next-line no-control-regex
  const first = msg.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").split(/\r?\n/)[0]!.trim();
  return `Detail: ${clip(first, 300)}`;
}

/** A heal message without its "run `npx playwright install …`" advice. */
function healReason(heal: HealResult): string {
  const reason = heal.message
    .replace(/\s*(?:[—-]\s*)?(?:Fallback:|Run|run)\s*`npx playwright[^`]*`(?:\s*(?:manually|instead))?\.?/g, "")
    .trim()
    .replace(/[.\s]+$/, "");
  return reason || heal.status;
}

/**
 * Install the FULL Chromium build (not headless-shell) via the bundled
 * playwright-core CLI, guaranteeing the revision matches the playwright the
 * package actually launches. Only needed for `--headed` runs; headless audits
 * use the headless-shell that {@link ensureHeadlessShell} provides.
 *
 * We route through the BUNDLED `playwright-core/cli.js` (resolved from this
 * package's node_modules) rather than a bare `npx playwright install`: npx
 * resolves whatever playwright version is latest on the registry, which can
 * pin a DIFFERENT chromium revision than the one we launch — the exact
 * version-skew trap that leaves a user "installed but still broken".
 */
export function installFullChromium(
  opts: { onProgress?: (line: string) => void } = {},
): HealResult {
  const progress = opts.onProgress ?? (() => {});
  try {
    const cliPath = path.join(
      path.dirname(esmRequire.resolve("playwright-core")),
      "cli.js",
    );
    if (!fs.existsSync(cliPath)) {
      return {
        status: "error",
        message:
          `playwright-core cli.js not found at ${cliPath} — ` +
          "run `npx playwright install chromium` manually.",
      };
    }
    progress(
      "Installing full Chromium via bundled Playwright (for --headed runs) ...",
    );
    execFileSync(process.execPath, [cliPath, "install", "chromium"], {
      stdio: "inherit",
    });
    return { status: "installed", message: "full Chromium installed" };
  } catch (err) {
    return {
      status: "error",
      message: `full Chromium install failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
