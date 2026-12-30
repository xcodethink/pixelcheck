/**
 * Unit tests for src/core/browser-install.ts.
 *
 * Network-free: covers the deterministic pieces — CfT platform-token
 * mapping and headless-shell path resolution against the real
 * playwright-core/browsers.json shipped in node_modules. The actual
 * download in ensureHeadlessShell() is exercised only for its no-op /
 * unsupported branches (no network egress from tests).
 */

import { describe, it, expect, afterEach, vi } from "vitest";
// Loaded here, and not within the time limit of the first test that needs it.
import "playwright-core";
import {
  cftPlatformToken,
  resolveHeadlessShell,
  isMissingBrowserBinaryError,
  launchWithBrowserAutoInstall,
  assertTrustedDownloadUrl,
  _setEnsureHeadlessShellForTests,
  MISSING_HEADED_BROWSER,
} from "../src/core/browser-install.js";
import { unzipCommands } from "../src/core/unpack-zip.js";

describe("assertTrustedDownloadUrl (— supply chain)", () => {
  it("accepts the real Chrome-for-Testing download hosts over HTTPS", () => {
    for (const u of [
      "https://cdn.playwright.dev/builds/cft/1234/chrome-headless-shell-mac-arm64.zip",
      "https://storage.googleapis.com/chrome-for-testing-public/x.zip",
      "https://playwright.download.prss.microsoft.com/dbazure/x.zip",
    ]) {
      expect(() => assertTrustedDownloadUrl(u)).not.toThrow();
    }
  });

  it("rejects an untrusted host (redirect-to-attacker)", () => {
    expect(() =>
      assertTrustedDownloadUrl("https://evil.example.com/chrome-headless-shell.zip"),
    ).toThrow(/untrusted host/i);
  });

  it("rejects non-HTTPS even on a trusted host", () => {
    expect(() =>
      assertTrustedDownloadUrl("http://cdn.playwright.dev/x.zip"),
    ).toThrow(/HTTPS required/i);
  });

  it("rejects a malformed URL", () => {
    expect(() => assertTrustedDownloadUrl("not a url")).toThrow(/malformed/i);
  });
});

describe("cftPlatformToken", () => {
  it("maps macOS arm64 / x64", () => {
    expect(cftPlatformToken("darwin", "arm64")).toBe("mac-arm64");
    expect(cftPlatformToken("darwin", "x64")).toBe("mac-x64");
  });

  it("maps linux x64", () => {
    expect(cftPlatformToken("linux", "x64")).toBe("linux64");
  });

  it("maps Windows x64 / ia32", () => {
    expect(cftPlatformToken("win32", "x64")).toBe("win64");
    expect(cftPlatformToken("win32", "ia32")).toBe("win32");
  });

  it("maps Linux arm64, which has a build of its own", () => {
    expect(cftPlatformToken("linux", "arm64")).toBe("linux-arm64");
  });

  it("returns null for combos with no published CfT headless-shell build", () => {
    expect(cftPlatformToken("linux", "ppc64")).toBeNull();
    expect(cftPlatformToken("darwin", "ppc")).toBeNull();
    expect(cftPlatformToken("freebsd" as NodeJS.Platform, "x64")).toBeNull();
  });
});

describe("resolveHeadlessShell", () => {
  it("resolves revision + path from playwright-core browsers.json", () => {
    const info = resolveHeadlessShell();
    // browsers.json is always present in this repo's node_modules.
    expect(info).not.toBeNull();
    if (!info) return;
    expect(info.revision).toMatch(/^\d+$/);
    // The executable lives under the underscore-named install dir, NOT the
    // hyphenated full-Chromium dir — this is the whole point of the check.
    expect(info.executablePath).toContain(
      `chromium_headless_shell-${info.revision}`,
    );
    expect(info.executablePath).toMatch(/chrome-headless-shell(\.exe)?$/);
    expect(typeof info.present).toBe("boolean");
  });

  it("install dir and executable share the same revision", () => {
    const info = resolveHeadlessShell();
    if (!info) return;
    expect(info.executablePath.startsWith(info.installDir)).toBe(true);
  });
});

describe("unzipCommands", () => {
  it("asks Windows for its own tar first, by its full path", () => {
    const [first, ...rest] = unzipCommands("win32", "C:\\d\\a.zip", "C:\\out");
    expect(first!.cmd).toMatch(/^[A-Z]:\\.*\\System32\\tar\.exe$/i);
    expect(first!.args).toEqual(["-xf", "C:\\d\\a.zip", "-C", "C:\\out"]);
    expect(rest.map((c) => c.cmd)).toEqual(["unzip", "tar"]);
  });

  it("starts with unzip elsewhere, where tar may not read a zip", () => {
    expect(unzipCommands("linux", "/d/a.zip", "/out").map((c) => c.cmd)).toEqual(["unzip", "tar"]);
  });
});

describe("isMissingBrowserBinaryError", () => {
  it("matches Playwright's missing-executable messages", () => {
    expect(
      isMissingBrowserBinaryError(
        new Error(
          "browserType.launch: Executable doesn't exist at /x/chromium_headless_shell-1217/y",
        ),
      ),
    ).toBe(true);
    expect(
      isMissingBrowserBinaryError(new Error("run npx playwright install")),
    ).toBe(true);
  });

  it("does NOT match unrelated runtime faults", () => {
    expect(
      isMissingBrowserBinaryError(new Error("Navigation timeout of 30000ms")),
    ).toBe(false);
    // Naming the browser is not saying it is missing: a crash of an
    // installed headless shell names it too.
    expect(
      isMissingBrowserBinaryError("missing chrome-headless-shell binary"),
    ).toBe(false);
    expect(
      isMissingBrowserBinaryError(new Error("connect ECONNREFUSED 127.0.0.1")),
    ).toBe(false);
    expect(isMissingBrowserBinaryError(null)).toBe(false);
  });
});

/** Playwright's real messages for a missing browser (trimmed paths, same banner). */
const BANNER = [
  "╔════════════════════════════════════════════════════════════╗",
  "║ Looks like Playwright was just installed or updated.       ║",
  "║ Please run the following command to download new browsers: ║",
  "║                                                            ║",
  "║     npx playwright install                                 ║",
  "╚════════════════════════════════════════════════════════════╝",
].join("\n");
const PLAYWRIGHT_HEADLESS_MISSING =
  "browserType.launch: Executable doesn't exist at /b/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell\n" + BANNER;
const PLAYWRIGHT_FULL_MISSING =
  "browserType.launch: Executable doesn't exist at /b/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing\n" + BANNER;

describe("launchWithBrowserAutoInstall", () => {
  afterEach(() => _setEnsureHeadlessShellForTests(null));

  it("returns the launch result and never heals on first-try success", async () => {
    const heal = vi.fn();
    _setEnsureHeadlessShellForTests(heal as never);
    const launch = vi.fn().mockResolvedValue("browser");
    await expect(launchWithBrowserAutoInstall(launch)).resolves.toBe("browser");
    expect(launch).toHaveBeenCalledTimes(1);
    expect(heal).not.toHaveBeenCalled();
  });

  it("rethrows a non-missing-binary error WITHOUT attempting a heal", async () => {
    const heal = vi.fn();
    _setEnsureHeadlessShellForTests(heal as never);
    const launch = vi
      .fn()
      .mockRejectedValue(new Error("Navigation timeout of 30000ms"));
    await expect(launchWithBrowserAutoInstall(launch)).rejects.toThrow(
      /Navigation timeout/,
    );
    expect(launch).toHaveBeenCalledTimes(1);
    expect(heal).not.toHaveBeenCalled();
  });

  it("heals once and retries when the binary is missing", async () => {
    const heal = vi
      .fn()
      .mockResolvedValue({ status: "installed", message: "installed" });
    _setEnsureHeadlessShellForTests(heal as never);
    const launch = vi
      .fn()
      .mockRejectedValueOnce(new Error("Executable doesn't exist at /x"))
      .mockResolvedValueOnce("browser");
    await expect(launchWithBrowserAutoInstall(launch)).resolves.toBe("browser");
    expect(launch).toHaveBeenCalledTimes(2);
    expect(heal).toHaveBeenCalledTimes(1);
  });

  it("downloads nothing for a browser other than Chromium", async () => {
    const heal = vi.fn();
    _setEnsureHeadlessShellForTests(heal as never);
    const missing = new Error("Executable doesn't exist at /x/firefox-1/firefox");
    const launch = vi.fn().mockRejectedValue(missing);
    await expect(launchWithBrowserAutoInstall(launch, { browser: "firefox" })).rejects.toBe(missing);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(heal).not.toHaveBeenCalled();
  });

  it("surfaces an actionable error when the heal itself fails", async () => {
    const heal = vi.fn().mockResolvedValue({
      status: "error",
      message: "self-heal failed: download failed. Fallback: `npx playwright install chromium-headless-shell`.",
    });
    _setEnsureHeadlessShellForTests(heal as never);
    const original = new Error(PLAYWRIGHT_HEADLESS_MISSING);
    const launch = vi.fn().mockRejectedValue(original);
    const err = (await launchWithBrowserAutoInstall(launch).catch((e: unknown) => e)) as Error;
    const [first, install, detail, ...more] = err.message.split("\n");
    expect(first).toBe(
      "The browser is not installed and installing it failed. Call the doctor tool with fix: true, or run `pixelcheck install` in a terminal, then retry.",
    );
    expect(install).toBe("Install error: self-heal failed: download failed");
    expect(detail).toMatch(/^Detail: browserType\.launch: Executable doesn't exist at /);
    expect(more).toEqual([]);
    // Neither the heal's nor Playwright's `npx playwright install` advice is repeated.
    expect(err.message).not.toMatch(/npx playwright install/);
    expect(err.cause).toBe(original);
    // Only the first launch ran; we did not blindly retry after a failed heal.
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it("does not heal a headed launch: it says to install the visible browser", async () => {
    const heal = vi.fn();
    _setEnsureHeadlessShellForTests(heal as never);
    const launch = vi.fn().mockRejectedValue(new Error(PLAYWRIGHT_HEADLESS_MISSING));
    const err = (await launchWithBrowserAutoInstall(launch, { headless: false }).catch((e: unknown) => e)) as Error;
    expect(err.message.split("\n")[0]).toBe(MISSING_HEADED_BROWSER);
    expect(err.message).toMatch(/pixelcheck install --headed/);
    expect(err.message).not.toMatch(/npx playwright install/);
    expect(heal).not.toHaveBeenCalled();
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it("recognises a missing full Chromium from the path when headless is not given", async () => {
    const heal = vi.fn();
    _setEnsureHeadlessShellForTests(heal as never);
    const launch = vi.fn().mockRejectedValue(new Error(PLAYWRIGHT_FULL_MISSING));
    await expect(launchWithBrowserAutoInstall(launch)).rejects.toThrow(MISSING_HEADED_BROWSER);
    expect(heal).not.toHaveBeenCalled();
  });
});

/**
 * Playwright's errors for a browser that is installed but does not start.
 * Each names the executable's path, as Playwright's launch errors always do.
 */
const SHELL_PATH = "/b/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell";
const LAUNCH_FAILURES: Array<[string, string]> = [
  [
    "a launch that hangs",
    `browserType.launch: Timeout 180000ms exceeded.\nCall log:\n  - <launching> ${SHELL_PATH} --disable-field-trial-config --headless\n  - <launched> pid=4242`,
  ],
  [
    "a browser that exits on start",
    `browserType.launch: Target page, context or browser has been closed\nBrowser logs:\n\n<launching> ${SHELL_PATH} --headless\n<launched> pid=4242\n[pid=4242] <process did exit: exitCode=1, signal=null>`,
  ],
  [
    "an executable that cannot be run",
    `browserType.launch: spawn Unknown system error -88\nCall log:\n  - <launching> ${SHELL_PATH} --headless`,
  ],
  [
    "missing system libraries",
    "browserType.launch: \n╔══════════════════════════════════════════════════════╗\n" +
      "║ Host system is missing dependencies to run browsers. ║\n" +
      "║ Please install them with the following command:      ║\n" +
      "║                                                      ║\n" +
      "║     sudo npx playwright install-deps                 ║\n" +
      "╚══════════════════════════════════════════════════════╝",
  ],
];

describe("a browser that is installed but does not start", () => {
  afterEach(() => _setEnsureHeadlessShellForTests(null));

  it.each(LAUNCH_FAILURES)("is not taken for a missing browser: %s", (_case, message) => {
    expect(isMissingBrowserBinaryError(new Error(message))).toBe(false);
  });

  it.each(LAUNCH_FAILURES)("launches once and installs nothing: %s", async (_case, message) => {
    const heal = vi.fn().mockResolvedValue({ status: "already-present", message: "already installed" });
    _setEnsureHeadlessShellForTests(heal as never);
    const original = new Error(message);
    const launch = vi.fn().mockRejectedValue(original);
    await expect(launchWithBrowserAutoInstall(launch)).rejects.toBe(original);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(heal).not.toHaveBeenCalled();
  });
});
