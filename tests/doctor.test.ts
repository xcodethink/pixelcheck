/**
 * Unit tests for src/commands/doctor.ts.
 *
 * Covers: each individual DoctorCheck (status / message / remedy shape)
 * + aggregate report (exitCode, ordering) + renderDoctorReport (lines,
 * verbose mode, summary tail).
 *
 * Network check uses a project-internal mock (we don't want to hit
 * real api.anthropic.com from tests).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findBrowser } from "../src/core/browser/other-browsers.js";
import {
  renderDoctorReport,
  runDoctor,
  type DoctorCheck,
  type DoctorReport,
} from "../src/commands/doctor.js";

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-test-"));
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  delete process.env.NO_PROXY;
  delete process.env.no_proxy;
  delete process.env.NODE_EXTRA_CA_CERTS;
  // Override AUDIT_HOME (legacy alias for PIXELCHECK_HOME, still
  // backward-compat-resolved) so we don't touch the user's real
  // ~/.pixelcheck/ during tests. PIXELCHECK_HOME, which the shared setup
  // sets, would win over it.
  delete process.env.PIXELCHECK_HOME;
  process.env.AUDIT_HOME = path.join(tmpRoot, "audit-home");
});

afterEach(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    // ignore
  }
  delete process.env.AUDIT_HOME;
});

function findCheck(report: DoctorReport, name: string): DoctorCheck {
  const c = report.checks.find((x) => x.name === name);
  if (!c) throw new Error(`Check not found: ${name}`);
  return c;
}

/** A report with a failed check: PixelCheck's folder is a file, so nothing can be written in it. */
async function failingDoctor(): Promise<DoctorReport> {
  fs.writeFileSync(process.env.AUDIT_HOME!, "a file, not a folder");
  const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true, skipBrowser: true });
  expect(findCheck(r, "Data directory writable").status).toBe("fail");
  return r;
}

describe("runDoctor — individual checks", () => {
  it("Node.js version reports ok on the running interpreter (>= 18)", async () => {
    const r = await runDoctor({
      projectDir: tmpRoot,
      skipNetwork: true,
    });
    const c = findCheck(r, "Node.js version");
    expect(c.status).toBe("ok");
    expect(c.message).toMatch(/v\d+\.\d+/);
  });

  it("Platform reports ok on tier-1 OS", async () => {
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const c = findCheck(r, "Platform");
    expect(["ok", "warn"]).toContain(c.status);
    expect(c.message).toContain(process.platform);
  });

  it("ANTHROPIC_API_KEY: unset is not a failure, and says what needs it", async () => {
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const c = findCheck(r, "ANTHROPIC_API_KEY");
    expect(c.status).toBe("skip");
    expect(c.message).toMatch(/^not set, and most uses do not need it/);
    for (const user of ["calibrate_critic", "run", "act and note steps"]) {
      expect(c.message).toContain(user);
    }
    // The calling AI does these without one.
    expect(c.message).not.toMatch(/audit_url|explore_url/);
    // Nothing to fix, so nobody is told to go and get a key.
    expect(c.remedy).toBeUndefined();
  });

  it("ANTHROPIC_API_KEY: ok when set with sk-ant- prefix", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-fake-test-1234567890abcdef";
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const c = findCheck(r, "ANTHROPIC_API_KEY");
    expect(c.status).toBe("ok");
    expect(c.detail).toContain("sk-ant-fake");
  });

  it("ANTHROPIC_API_KEY: warns when set with unusual prefix", async () => {
    process.env.ANTHROPIC_API_KEY = "ANT-fake-1234";
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const c = findCheck(r, "ANTHROPIC_API_KEY");
    expect(c.status).toBe("warn");
    expect(c.message).toContain("unusual");
  });

  it("config.yaml: warns when missing", async () => {
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const c = findCheck(r, "config.yaml");
    expect(c.status).toBe("warn");
    expect(c.remedy).toContain("pixelcheck init");
  });

  it("config.yaml: ok when present", async () => {
    fs.writeFileSync(path.join(tmpRoot, "config.yaml"), "project_name: x");
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const c = findCheck(r, "config.yaml");
    expect(c.status).toBe("ok");
  });

  it("scenarios/ directory: warns when missing", async () => {
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const c = findCheck(r, "scenarios/ directory");
    expect(c.status).toBe("warn");
  });

  it("scenarios/ directory: warns when empty", async () => {
    fs.mkdirSync(path.join(tmpRoot, "scenarios"));
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const c = findCheck(r, "scenarios/ directory");
    expect(c.status).toBe("warn");
    expect(c.message).toContain("no *.yaml");
  });

  it("scenarios/ directory: ok when contains yaml files", async () => {
    fs.mkdirSync(path.join(tmpRoot, "scenarios"));
    fs.writeFileSync(path.join(tmpRoot, "scenarios", "smoke.yaml"), "id: x");
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const c = findCheck(r, "scenarios/ directory");
    expect(c.status).toBe("ok");
    expect(c.message).toContain("1 scenario");
  });

  it("personas/ directory: skip when missing (built-in fallback)", async () => {
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const c = findCheck(r, "personas/ directory");
    expect(c.status).toBe("skip");
    expect(c.message).toContain("built-in");
  });

  it("personas/ directory: ok when contains custom yaml", async () => {
    fs.mkdirSync(path.join(tmpRoot, "personas"));
    fs.writeFileSync(path.join(tmpRoot, "personas", "us-mobile.yaml"), "id: x");
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const c = findCheck(r, "personas/ directory");
    expect(c.status).toBe("ok");
  });

  it("Network proxy: skip when no env vars set", async () => {
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const c = findCheck(r, "Network proxy");
    expect(c.status).toBe("skip");
    expect(c.message).toContain("direct connection");
  });

  it("Network proxy: ok when HTTPS_PROXY set", async () => {
    process.env.HTTPS_PROXY = "http://proxy.corp:8080";
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const c = findCheck(r, "Network proxy");
    expect(c.status).toBe("ok");
    expect(c.message).toContain("HTTPS_PROXY");
  });

  it("Data directory writable: ok when AUDIT_HOME is writable", async () => {
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const c = findCheck(r, "Data directory writable");
    expect(c.status).toBe("ok");
    expect(c.message).toContain(tmpRoot);
  });

  it("api.anthropic.com reachable: skipped when --skip-network", async () => {
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const c = findCheck(r, "api.anthropic.com reachable");
    expect(c.status).toBe("skip");
    expect(c.message).toContain("--skip-network");
  });

  it("Headless-shell binary: skipped when --skip-browser", async () => {
    const r = await runDoctor({
      projectDir: tmpRoot,
      skipNetwork: true,
      skipBrowser: true,
    });
    const c = findCheck(r, "Headless-shell binary");
    expect(c.status).toBe("skip");
    expect(c.message).toContain("--skip-browser");
  });

  it("Headless-shell binary: distinct check from full Chromium binary", async () => {
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    // Both checks must be present and separate — the historical bug was that
    // only the full-Chromium check existed.
    const chromium = findCheck(r, "Chromium binary");
    const headless = findCheck(r, "Headless-shell binary");
    expect(chromium.name).not.toBe(headless.name);
    // Headless-shell is `fail` when missing (it breaks every audit), `ok`
    // when present. Full Chromium is `ok`/`skip` (only headed runs need it).
    expect(["ok", "fail"]).toContain(headless.status);
    // When missing, the remedy must point at the self-heal path.
    if (headless.status === "fail") {
      expect(headless.remedy).toMatch(/install|doctor --fix/);
    }
  });

  it.each([["firefox", "Firefox"], ["webkit", "WebKit"]] as const)("lists %s when it is installed", async (name, title) => {
    const cache = fs.mkdtempSync(path.join(os.tmpdir(), "pw-firefox-"));
    vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", cache);
    try {
      const { executablePath } = findBrowser(name)!;
      fs.mkdirSync(path.dirname(executablePath), { recursive: true });
      fs.writeFileSync(executablePath, "");
      const c = findCheck(await runDoctor({ projectDir: tmpRoot, skipNetwork: true }), `${title} binary`);
      expect(c).toMatchObject({ status: "ok", section: "mcp", detail: `Path: ${executablePath}` });
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(cache, { recursive: true, force: true });
    }
  });

  it("Headless-shell missing → FAIL + honest summary (clean-room repro)", async () => {
    // Point Playwright at an empty browser cache to simulate a fresh machine
    // where the headless-shell was never downloaded. This is the exact
    // first-run state that previously reported "[OK]"/"[WARN]" + an
    // "audits will work" summary while the first launch then crashed.
    const emptyCache = fs.mkdtempSync(path.join(os.tmpdir(), "pw-empty-"));
    const prev = process.env.PLAYWRIGHT_BROWSERS_PATH;
    process.env.PLAYWRIGHT_BROWSERS_PATH = emptyCache;
    try {
      const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
      const headless = findCheck(r, "Headless-shell binary");
      expect(headless.status).toBe("fail");
      expect(headless.remedy).toMatch(/install|doctor --fix/);

      // Full Chromium absence must NOT be a blocking signal (headless audits
      // don't need it).
      const chromium = findCheck(r, "Chromium binary");
      expect(chromium.status).toBe("skip");

      // Nor is a browser that only a call that names it needs. It is not
      // downloaded by --fix, so the report says what does.
      const firefox = findCheck(r, "Firefox binary");
      expect(firefox.status).toBe("skip");
      expect(firefox.message).toMatch(/not installed.*optional.*`pixelcheck install firefox`/);
      expect(firefox.detail).toContain(emptyCache);
      expect(findCheck(r, "WebKit binary").message).toMatch(/not installed.*optional.*`pixelcheck install webkit`/);

      // The aggregate must be blocking, and the rendered summary must NOT
      // claim audits will work — the core lie this fix removes.
      expect(r.exitCode).toBe(1);
      const summary = renderDoctorReport(r).join("\n");
      expect(summary).not.toMatch(/audits will work/i);
      expect(summary).toMatch(/blocking failure/i);
    } finally {
      if (prev === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
      else process.env.PLAYWRIGHT_BROWSERS_PATH = prev;
      fs.rmSync(emptyCache, { recursive: true, force: true });
    }
  });
});

describe("runDoctor — aggregate exitCode", () => {
  it("exitCode 0 when ANTHROPIC_API_KEY is missing", async () => {
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true, skipBrowser: true });
    expect(r.exitCode).toBe(0);
  });

  it("exitCode 1 when a check fails", async () => {
    expect((await failingDoctor()).exitCode).toBe(1);
  });

  it("exitCode 0 when no fails (warnings allowed)", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-1234";
    fs.writeFileSync(path.join(tmpRoot, "config.yaml"), "project_name: x");
    fs.mkdirSync(path.join(tmpRoot, "scenarios"));
    fs.writeFileSync(path.join(tmpRoot, "scenarios", "smoke.yaml"), "id: x");
    const r = await runDoctor({
      projectDir: tmpRoot,
      skipNetwork: true,
      skipBrowser: true,
    });
    expect(r.exitCode).toBe(0);
  });
});

describe("renderDoctorReport", () => {
  it("includes [OK] / [WARN] / [FAIL] / [SKIP] glyph + name + message per check", async () => {
    const lines = renderDoctorReport(await failingDoctor());
    expect(lines.find((l) => l.includes("Data directory writable"))).toMatch(/^\[FAIL\] /);
    expect(lines.find((l) => l.includes("ANTHROPIC_API_KEY:"))).toMatch(/^\[SKIP\] ANTHROPIC_API_KEY: not set/);
    expect(lines.find((l) => l.includes("config.yaml"))).toMatch(/^\[WARN\] /);
    expect(lines.find((l) => l.includes("Node.js version"))).toMatch(/^\[OK\] /);
  });

  it("includes the remedy on the next line for fail / warn checks", async () => {
    const r = await failingDoctor();
    const lines = renderDoctorReport(r);
    for (const name of ["Data directory writable", "config.yaml"]) {
      const idx = lines.findIndex((l) => l.includes(`${name}:`));
      expect(idx, name).toBeGreaterThanOrEqual(0);
      expect(lines[idx + 1], name).toContain(`→ ${findCheck(r, name).remedy}`);
    }
  });

  it("includes detail line when --verbose AND check has detail", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-fake-test-12345";
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const lines = renderDoctorReport(r, { verbose: true });
    const apiIdx = lines.findIndex((l) => l.includes("ANTHROPIC_API_KEY"));
    expect(lines[apiIdx + 1]).toContain("sk-ant-fake");
  });

  it("does NOT include detail line without --verbose", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-fake-test-12345";
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const lines = renderDoctorReport(r); // no verbose
    expect(lines.find((l) => l.includes("sk-ant-fake"))).toBeUndefined();
  });

  it("ends with summary: 'N blocking failure(s)' when fails exist", async () => {
    const lines = renderDoctorReport(await failingDoctor());
    const tail = lines[lines.length - 1]!;
    expect(tail).toMatch(/blocking failure/);
  });

  it("ends with 'All checks passed' when nothing fails / warns", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-1234";
    fs.writeFileSync(path.join(tmpRoot, "config.yaml"), "project_name: x");
    fs.mkdirSync(path.join(tmpRoot, "scenarios"));
    fs.writeFileSync(path.join(tmpRoot, "scenarios", "smoke.yaml"), "id: x");
    const r = await runDoctor({
      projectDir: tmpRoot,
      skipNetwork: true,
      skipBrowser: true,
    });
    const lines = renderDoctorReport(r);
    expect(lines[lines.length - 1]).toContain("All checks passed");
  });
});

// ─────────────────────────────────────────────────────────────
// Edge cases — env values that surprise the heuristic
// ─────────────────────────────────────────────────────────────

describe("runDoctor — edge cases", () => {
  it("ANTHROPIC_API_KEY: warns when set to whitespace / garbage prefix", async () => {
    process.env.ANTHROPIC_API_KEY = "garbage-not-a-real-prefix";
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const apiKey = r.checks.find((c) => c.name === "ANTHROPIC_API_KEY")!;
    expect(apiKey.status).toBe("warn");
    expect(apiKey.message).toMatch(/format looks unusual/);
    expect(apiKey.remedy).toMatch(/console\.anthropic\.com/);
  });

  it("ANTHROPIC_API_KEY: includes only first 12 chars in detail (privacy)", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-secret-DONT-LEAK-IN-DETAIL";
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const apiKey = r.checks.find((c) => c.name === "ANTHROPIC_API_KEY")!;
    expect(apiKey.status).toBe("ok");
    expect(apiKey.detail).toMatch(/sk-ant-secre/);
    // Sensitive tail should NOT appear
    expect(apiKey.detail ?? "").not.toContain("DONT-LEAK");
  });

  it("Network proxy: lists HTTPS_PROXY when set", async () => {
    process.env.HTTPS_PROXY = "http://proxy.corp:8080";
    try {
      const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
      const proxy = r.checks.find((c) => c.name === "Network proxy")!;
      expect(proxy.status).toBe("ok");
      expect(proxy.message).toContain("HTTPS_PROXY=http://proxy.corp:8080");
    } finally {
      delete process.env.HTTPS_PROXY;
    }
  });

  it("Network proxy: combines HTTPS_PROXY + NO_PROXY + NODE_EXTRA_CA_CERTS", async () => {
    process.env.HTTPS_PROXY = "http://proxy:3128";
    process.env.NO_PROXY = "localhost,127.0.0.1";
    process.env.NODE_EXTRA_CA_CERTS = "/etc/ssl/corp-ca.pem";
    try {
      const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
      const proxy = r.checks.find((c) => c.name === "Network proxy")!;
      expect(proxy.status).toBe("ok");
      expect(proxy.message).toContain("HTTPS_PROXY=");
      expect(proxy.message).toContain("NO_PROXY=");
      expect(proxy.message).toContain("NODE_EXTRA_CA_CERTS=");
    } finally {
      delete process.env.HTTPS_PROXY;
      delete process.env.NO_PROXY;
      delete process.env.NODE_EXTRA_CA_CERTS;
    }
  });

  it("Network proxy: lowercase https_proxy alias is also recognised", async () => {
    process.env.https_proxy = "http://lowercase-proxy:8080";
    try {
      const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
      const proxy = r.checks.find((c) => c.name === "Network proxy")!;
      expect(proxy.status).toBe("ok");
      expect(proxy.message).toContain("lowercase-proxy");
    } finally {
      delete process.env.https_proxy;
    }
  });

  it("scenarios/ directory: ok when contains many yaml files", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    fs.mkdirSync(path.join(tmpRoot, "scenarios"));
    for (let i = 0; i < 7; i++) {
      fs.writeFileSync(
        path.join(tmpRoot, "scenarios", `s${i}.yaml`),
        `id: s${i}`,
      );
    }
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const scenarios = r.checks.find((c) => c.name === "scenarios/ directory")!;
    expect(scenarios.status).toBe("ok");
    expect(scenarios.message).toMatch(/7 scenario file/);
  });

  it("personas/ directory: skip when present-but-empty", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    fs.mkdirSync(path.join(tmpRoot, "personas"));
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const personas = r.checks.find((c) => c.name === "personas/ directory")!;
    expect(personas.status).toBe("skip");
    expect(personas.message).toMatch(/built-in personas/);
  });

  it("scenarios/ directory: ignores non-yaml files", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    fs.mkdirSync(path.join(tmpRoot, "scenarios"));
    fs.writeFileSync(path.join(tmpRoot, "scenarios", "README.md"), "x");
    fs.writeFileSync(path.join(tmpRoot, "scenarios", "smoke.json"), "{}");
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const scenarios = r.checks.find((c) => c.name === "scenarios/ directory")!;
    expect(scenarios.status).toBe("warn");
    expect(scenarios.message).toMatch(/no \*\.yaml/);
  });

  it("AUDIT_HOME: respects override (data directory writable check uses it)", async () => {
    const auditHome = path.join(tmpRoot, "custom-audit-home");
    process.env.AUDIT_HOME = auditHome;
    try {
      const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
      const dataDir = r.checks.find((c) => c.name === "Data directory writable")!;
      expect(dataDir.status).toBe("ok");
      expect(dataDir.message).toContain(auditHome);
    } finally {
      delete process.env.AUDIT_HOME;
    }
  });

  it("Data directory writable: fails gracefully when AUDIT_HOME is unwritable", async () => {
    // Create a read-only file at the AUDIT_HOME path so mkdir fails
    const blocker = path.join(tmpRoot, "blocker-file");
    fs.writeFileSync(blocker, "x");
    process.env.AUDIT_HOME = blocker; // file in place of dir → mkdir fails
    try {
      const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
      const dataDir = r.checks.find((c) => c.name === "Data directory writable")!;
      expect(dataDir.status).toBe("fail");
      expect(dataDir.remedy).toMatch(/AUDIT_HOME|writable path|permissions/);
    } finally {
      delete process.env.AUDIT_HOME;
      fs.unlinkSync(blocker);
    }
  });

  it("renderDoctorReport summary shows fail count when failures present", async () => {
    const lines = renderDoctorReport(await failingDoctor());
    const tail = lines.slice(-3).join("\n");
    expect(tail).toMatch(/^1 blocking failure/m);
  });

  it("renderDoctorReport ends with 'All checks passed' on a clean project", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-1234";
    fs.writeFileSync(path.join(tmpRoot, "config.yaml"), "project_name: x");
    fs.mkdirSync(path.join(tmpRoot, "scenarios"));
    fs.writeFileSync(path.join(tmpRoot, "scenarios", "smoke.yaml"), "id: x");
    fs.mkdirSync(path.join(tmpRoot, "personas"));
    fs.writeFileSync(path.join(tmpRoot, "personas", "p.yaml"), "id: p");
    const r = await runDoctor({
      projectDir: tmpRoot,
      skipNetwork: true,
      skipBrowser: true,
    });
    const lines = renderDoctorReport(r);
    expect(lines[lines.length - 1]).toContain("All checks passed");
  });
});

describe("runDoctor — browser profiles in reports/", () => {
  const NAME = "Browser profiles in reports/";

  it("warns about each profile a persistent-storage scenario left under reports/", async () => {
    const profile = path.join(tmpRoot, "reports", "20261208_run", "us__login", "user-data");
    const mcpProfile = path.join(tmpRoot, "reports", "mcp", "20261208_run", "us__login", "user-data");
    fs.mkdirSync(path.join(profile, "Default"), { recursive: true });
    fs.mkdirSync(mcpProfile, { recursive: true });
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true, skipBrowser: true });
    const c = findCheck(r, NAME);
    expect(c.status).toBe("warn");
    expect(c.message).toContain("2 found");
    expect(c.message).toContain(path.join("reports", "20261208_run", "us__login", "user-data"));
    expect(c.remedy).toMatch(/cookies/);
  });

  it("adds no line when there are none", async () => {
    fs.mkdirSync(path.join(tmpRoot, "reports", "20261208_run", "us__home"), { recursive: true });
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true, skipBrowser: true });
    expect(r.checks.some((x) => x.name === NAME)).toBe(false);
  });

  it.runIf(process.platform !== "win32")("does not follow a link out of reports/", async () => {
    const outside = path.join(tmpRoot, "outside");
    fs.mkdirSync(path.join(outside, "unit", "user-data"), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, "reports"), { recursive: true });
    fs.symlinkSync(outside, path.join(tmpRoot, "reports", "linked"));
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true, skipBrowser: true });
    expect(r.checks.some((x) => x.name === NAME)).toBe(false);
  });
});
