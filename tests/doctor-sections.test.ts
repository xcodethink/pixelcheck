/**
 * The doctor report in two sections: what the MCP page tools need (no API
 * key) and what audits and model calls also need. Plus the live probes the
 * CLI and the MCP tool turn on: a browser launch, an MCP handshake, and a
 * check of the key against the Models API. Probes are replaced here; the
 * real handshake runs in tests/doctor-cli-e2e.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  looksLikePlaceholder,
  renderDoctorReport,
  runDoctor,
  type DoctorProbes,
  type DoctorReport,
} from "../src/commands/doctor.js";
import { SECTION_TITLES, auditsReady, exitCodeFor, sectionFailures } from "../src/commands/doctor-sections.js";

let tmpRoot: string;
/** The folder the shared setup gives every test run. */
const SHARED_HOME = process.env.PIXELCHECK_HOME;
const savedKey = process.env.ANTHROPIC_API_KEY;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-sections-"));
  delete process.env.ANTHROPIC_API_KEY;
  process.env.PIXELCHECK_HOME = path.join(tmpRoot, "home");
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  process.env.PIXELCHECK_HOME = SHARED_HOME;
  if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = savedKey;
});

const check = (r: DoctorReport, name: string) => {
  const c = r.checks.find((x) => x.name === name);
  if (!c) throw new Error(`no check named ${name}: ${r.checks.map((x) => x.name).join(", ")}`);
  return c;
};

function probes(over: Partial<DoctorProbes> = {}): DoctorProbes {
  return {
    launchBrowser: vi.fn(async () => {}),
    mcpHandshake: vi.fn(async () => ({ version: "9.9.9", tools: 14 })),
    verifyKey: vi.fn(async () => ({ kind: "accepted" as const })),
    reachAnthropic: vi.fn(async () => ({
      name: "api.anthropic.com reachable",
      status: "ok" as const,
      message: "HTTP 405",
    })),
    ...over,
  };
}

describe("two sections", () => {
  it("puts every check in a section: the key in audits, Node in the page tools", async () => {
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true, skipBrowser: true });
    for (const c of r.checks) expect(["mcp", "audit"], c.name).toContain(c.section);
    expect(check(r, "ANTHROPIC_API_KEY").section).toBe("audit");
    expect(check(r, "config.yaml").section).toBe("audit");
    expect(check(r, "Node.js version").section).toBe("mcp");
    expect(check(r, "Headless-shell binary").section).toBe("mcp");
  });

  it("without a key: the page tools are ready, audits are not, and nothing has failed", async () => {
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true, skipBrowser: true });
    expect(check(r, "ANTHROPIC_API_KEY").status).toBe("skip");
    expect(sectionFailures(r.checks, "mcp")).toBe(0);
    expect(sectionFailures(r.checks, "audit")).toBe(0);
    expect(auditsReady(r.checks)).toBe(false);
    expect(exitCodeFor(r.checks, "mcp")).toBe(0);
    expect(exitCodeFor(r.checks, "all")).toBe(0);
    expect(r.exitCode).toBe(0);

    process.env.ANTHROPIC_API_KEY = "sk-ant-test-1234";
    const withKey = await runDoctor({ projectDir: tmpRoot, skipNetwork: true, skipBrowser: true });
    expect(auditsReady(withKey.checks)).toBe(true);
  });

  it("renders both sections, each with its verdict, and keeps the summary last", async () => {
    const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true, skipBrowser: true });
    const lines = renderDoctorReport(r);
    const mcpAt = lines.indexOf(SECTION_TITLES.mcp);
    const auditAt = lines.indexOf(SECTION_TITLES.audit);
    expect(mcpAt).toBeGreaterThanOrEqual(0);
    expect(auditAt).toBeGreaterThan(mcpAt);
    expect(lines.slice(mcpAt, auditAt)).toContain("  Ready.");
    expect(lines.slice(auditAt)).toContain("  Not ready: ANTHROPIC_API_KEY is not set.");
    expect(lines.at(-1)).toMatch(/The MCP tools are ready, audits and reviews by your AI included; `pixelcheck run` needs ANTHROPIC_API_KEY for the steps a model does\.$/);
  });

  it("counts the failures of a section that has any", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-1234";
    const r = await runDoctor({
      projectDir: tmpRoot,
      skipBrowser: true,
      verifyKey: true,
      probes: probes({ verifyKey: async () => ({ kind: "rejected", status: 401 }) }),
    });
    const lines = renderDoctorReport(r);
    expect(lines.slice(lines.indexOf(SECTION_TITLES.audit))).toContain("  Not ready: 1 blocking failure(s).");
    expect(lines.at(-1)).toMatch(/^1 blocking failure\(s\)/);
  });
});

describe("the key", () => {
  it("a placeholder is reported as not a real key, and not sent to the API", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-...";
    const p = probes();
    const r = await runDoctor({ projectDir: tmpRoot, skipBrowser: true, verifyKey: true, probes: p });
    expect(check(r, "ANTHROPIC_API_KEY")).toMatchObject({
      status: "warn",
      message: "set to a placeholder, not a real key",
      section: "audit",
    });
    expect(p.verifyKey).not.toHaveBeenCalled();
    // The reachability check runs instead, through its probe: a unit test
    // must not send a request to api.anthropic.com.
    expect(p.reachAnthropic).toHaveBeenCalledOnce();
  });

  it.each([
    "sk-ant-...",
    "sk-ant-xxxxxxxx",
    "<your key>",
    "your-api-key-here",
    "sk-ant-placeholder",
  ])("%s looks like a placeholder", (k) => {
    expect(looksLikePlaceholder(k)).toBe(true);
  });

  it.each(["sk-ant-api03-AbCdEf0123456789", "sk-ant-fake-test-1234567890abcdef"])(
    "%s does not",
    (k) => {
      expect(looksLikePlaceholder(k)).toBe(false);
    },
  );

  it("an accepted key is ok, and replaces the reachability check", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-AbCdEf0123456789";
    const p = probes();
    const r = await runDoctor({ projectDir: tmpRoot, skipBrowser: true, verifyKey: true, probes: p });
    expect(p.verifyKey).toHaveBeenCalledWith("sk-ant-api03-AbCdEf0123456789");
    expect(check(r, "ANTHROPIC_API_KEY accepted")).toMatchObject({ status: "ok", section: "audit" });
    expect(r.checks.some((c) => c.name === "api.anthropic.com reachable")).toBe(false);
    expect(p.reachAnthropic).not.toHaveBeenCalled();
  });

  it("a rejected key fails audits only", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-AbCdEf0123456789";
    for (const status of [401, 403] as const) {
      const r = await runDoctor({
        projectDir: tmpRoot,
        skipBrowser: true,
        verifyKey: true,
        probes: probes({ verifyKey: async () => ({ kind: "rejected", status }) }),
      });
      const c = check(r, "ANTHROPIC_API_KEY accepted");
      expect(c.status).toBe("fail");
      expect(c.message).toContain(`HTTP ${status}`);
      expect(exitCodeFor(r.checks, "mcp")).toBe(0);
      expect(exitCodeFor(r.checks, "all")).toBe(1);
    }
  });

  it("a key that could not be checked is a warning, not a failure", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-AbCdEf0123456789";
    const r = await runDoctor({
      projectDir: tmpRoot,
      skipBrowser: true,
      verifyKey: true,
      probes: probes({ verifyKey: async () => ({ kind: "unknown", reason: "timed out after 5 s" }) }),
    });
    expect(check(r, "ANTHROPIC_API_KEY accepted")).toMatchObject({
      status: "warn",
      message: "could not verify: timed out after 5 s",
    });
  });

  it("with --skip-network the key is not sent", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-AbCdEf0123456789";
    const p = probes();
    const r = await runDoctor({
      projectDir: tmpRoot,
      skipBrowser: true,
      skipNetwork: true,
      verifyKey: true,
      probes: p,
    });
    expect(p.verifyKey).not.toHaveBeenCalled();
    expect(check(r, "ANTHROPIC_API_KEY accepted").status).toBe("skip");
  });

  it("the key does not appear in the report", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-SECRET-DO-NOT-PRINT-0000";
    const r = await runDoctor({
      projectDir: tmpRoot,
      skipBrowser: true,
      verifyKey: true,
      probes: probes({ verifyKey: async () => ({ kind: "rejected", status: 401 }) }),
    });
    expect(renderDoctorReport(r, { verbose: true }).join("\n")).not.toContain("SECRET-DO-NOT-PRINT");
  });
});

describe("the browser and the MCP server", () => {
  it("are not probed unless asked, or with --skip-browser", async () => {
    const p = probes();
    await runDoctor({ projectDir: tmpRoot, skipNetwork: true, probes: p });
    await runDoctor({
      projectDir: tmpRoot,
      skipNetwork: true,
      skipBrowser: true,
      launchBrowser: true,
      mcpHandshake: true,
      probes: p,
    });
    expect(p.launchBrowser).not.toHaveBeenCalled();
    expect(p.mcpHandshake).not.toHaveBeenCalled();
  });

  it("a handshake that works is ok; one that fails fails the page tools", async () => {
    const ok = await runDoctor({
      projectDir: tmpRoot,
      skipNetwork: true,
      mcpHandshake: true,
      probes: probes(),
    });
    expect(check(ok, "MCP server handshake")).toMatchObject({
      status: "ok",
      message: "pixelcheck-mcp 9.9.9 answered with 14 tools",
      section: "mcp",
    });
    const bad = await runDoctor({
      projectDir: tmpRoot,
      skipNetwork: true,
      mcpHandshake: true,
      probes: probes({
        mcpHandshake: async () => {
          throw new Error("no handshake within 15 s\nmore detail");
        },
      }),
    });
    expect(check(bad, "MCP server handshake")).toMatchObject({
      status: "fail",
      message: "failed: no handshake within 15 s",
    });
    expect(exitCodeFor(bad.checks, "mcp")).toBe(1);
  });

  it("skips the launch when the headless-shell binary is missing", async () => {
    const saved = process.env.PLAYWRIGHT_BROWSERS_PATH;
    process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(tmpRoot, "no-browsers");
    try {
      const p = probes();
      const r = await runDoctor({ projectDir: tmpRoot, skipNetwork: true, launchBrowser: true, probes: p });
      expect(check(r, "Headless-shell binary").status).toBe("fail");
      expect(check(r, "Browser launch").status).toBe("skip");
      expect(check(r, "Browser launch").section).toBe("mcp");
      expect(p.launchBrowser).not.toHaveBeenCalled();
    } finally {
      if (saved === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
      else process.env.PLAYWRIGHT_BROWSERS_PATH = saved;
    }
  });

  it("a browser that fails to launch fails the page tools", async () => {
    const r = await runDoctor({
      projectDir: tmpRoot,
      skipNetwork: true,
      launchBrowser: true,
      probes: probes({
        launchBrowser: async () => {
          throw new Error("browserType.launch: Target page, context or browser has been closed");
        },
      }),
    });
    const launch = check(r, "Browser launch");
    // When the headless shell is missing, the launch is skipped rather than
    // failed twice; either way the page tools are not ready.
    if (check(r, "Headless-shell binary").status === "fail") {
      expect(launch.status).toBe("skip");
    } else {
      expect(launch).toMatchObject({ status: "fail", section: "mcp" });
      expect(launch.message).toContain("browserType.launch");
    }
    expect(exitCodeFor(r.checks, "mcp")).toBe(1);
  });
});
