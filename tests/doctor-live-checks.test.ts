/**
 * The checks of doctor that ask something else for an answer: the Models API
 * about a key, api.anthropic.com whether it can be reached, the MCP server
 * for a handshake, the browser for a page. Each is answered by a stand-in on
 * this machine, and the report must say what went wrong and what to do.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./helpers/agent-component-loaded.js";
// Loaded here, and not within the time limit of the first test that needs them.
import "@anthropic-ai/sdk";
import "playwright-core";

const fake = vi.hoisted(() => ({ request: undefined as unknown, title: "pixelcheck doctor" }));

vi.mock("node:https", async (original) => {
  const real = await original<typeof import("node:https")>();
  return { ...real, request: (...args: unknown[]) => (fake.request as (...a: unknown[]) => unknown)(...args) };
});
vi.mock("playwright", () => ({
  chromium: {
    launch: async () => ({ newPage: async () => ({ goto: async () => null, title: async () => fake.title }), close: async () => {} }),
  },
  firefox: { executablePath: () => undefined },
  webkit: { executablePath: () => undefined },
}));

const { launchBrowserProbe, mcpHandshakeProbe, renderDoctorReport, runDoctor } = await import("../src/commands/doctor.js");
type Options = NonNullable<Parameters<typeof runDoctor>[0]>;

let folder: string;
const servers: http.Server[] = [];

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-live-"));
  vi.stubEnv("PIXELCHECK_HOME", path.join(folder, "home"));
  vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test-1234");
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  fs.rmSync(folder, { recursive: true, force: true });
});

/** The check called `name`, and the lines the terminal prints for it. */
async function checked(name: string, options: Options) {
  const report = await runDoctor({ projectDir: folder, ...options });
  const found = report.checks.find((c) => c.name === name);
  if (!found) throw new Error(`no check named ${name}`);
  const lines = renderDoctorReport(report);
  const at = lines.findIndex((l) => l.includes(`${name}: `));
  return { ...found, exitCode: report.exitCode, printed: lines.slice(at, at + 2).join("\n") };
}

/** Have the Models API answer from this machine. */
async function apiAnswers(handler: http.RequestListener): Promise<void> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  vi.stubEnv("ANTHROPIC_BASE_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
}

const refusing = (status: number, type: string) => (_: http.IncomingMessage, res: http.ServerResponse) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type, message: "no" } }));
};

describe("what the Models API says about the key", () => {
  const verify = () => checked("ANTHROPIC_API_KEY accepted", { skipBrowser: true, verifyKey: true });

  it("is ok when it lists the models", async () => {
    const asked: string[] = [];
    await apiAnswers((req, res) => {
      asked.push(`${req.method} ${req.url} ${req.headers["x-api-key"]}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [], has_more: false, first_id: null, last_id: null }));
    });
    expect(await verify()).toMatchObject({ status: "ok", message: "the Anthropic API accepted the key" });
    expect(asked).toEqual(["GET /v1/models?limit=1 sk-ant-test-1234"]);
  });

  it.each([
    [401, "authentication_error", /HTTP 401: the key is invalid or revoked/],
    [403, "permission_error", /HTTP 403: the key lacks permission/],
  ])("is a failure on HTTP %i, with what to do about the key", async (status, type, message) => {
    await apiAnswers(refusing(status, type));
    const found = await verify();
    expect(found).toMatchObject({ status: "fail", exitCode: 1 });
    expect(found.message).toMatch(message);
    expect(found.printed).toContain("Create a key at https://console.anthropic.com/settings/keys");
  });

  it("is not held against the key when the API itself is in trouble", async () => {
    let calls = 0;
    await apiAnswers((req, res) => {
      calls++;
      refusing(529, "overloaded_error")(req, res);
    });
    expect(await verify()).toMatchObject({ status: "warn", exitCode: 0, message: "could not verify: the Anthropic API answered HTTP 529" });
    expect(calls).toBe(1);
  });

  it("is not held against the key when nothing answers at all", async () => {
    vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:1");
    expect(await verify()).toMatchObject({ status: "warn", message: "could not verify: could not connect to the Anthropic API" });
  });

  it("is given up after 5 seconds without an answer", async () => {
    let asked = (): void => undefined;
    const reached = new Promise<void>((resolve) => (asked = resolve));
    await apiAnswers(() => asked());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const found = verify();
    await reached;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await found).toMatchObject({ status: "warn", message: "could not verify: timed out after 5 s" });
  });
});

describe("whether api.anthropic.com can be reached", () => {
  const reach = () => checked("api.anthropic.com reachable", { skipBrowser: true });
  /** `https.request` that `answers` once the request was sent. */
  const answering = (answer: (req: EventEmitter, callback: (res: unknown) => void) => void) => {
    fake.request = (options: { hostname: string; port: number; method: string }, callback: (res: unknown) => void) => {
      expect(options).toMatchObject({ hostname: "api.anthropic.com", port: 443, method: "HEAD" });
      const req = Object.assign(new EventEmitter(), { end: () => queueMicrotask(() => answer(req, callback)), destroy: vi.fn() });
      return req;
    };
  };

  it("is ok on any answer, a refusal of the bare request included", async () => {
    answering((_, callback) => callback({ statusCode: 405, resume: () => {} }));
    expect(await reach()).toMatchObject({ status: "ok", message: "HTTP 405", detail: "Server response: 405 " });
  });

  it("points at the proxy settings when the connection fails, and at the network when nothing answers", async () => {
    answering((req) => req.emit("error", new Error("getaddrinfo ENOTFOUND api.anthropic.com")));
    const refused = await reach();
    expect(refused).toMatchObject({ status: "fail", exitCode: 1, message: "unreachable: getaddrinfo ENOTFOUND api.anthropic.com" });
    expect(refused.printed).toContain("Check your firewall / proxy config");
    answering((req) => req.emit("timeout"));
    expect(await reach()).toMatchObject({ status: "fail", message: "timed out after 5s" });
  });
});

describe("the handshake with the MCP server", () => {
  const script = (code: string): string => {
    const file = path.join(folder, "server.mjs");
    fs.writeFileSync(file, code);
    return file;
  };

  it("says that the server file is missing, by its path", async () => {
    const entry = path.join(folder, "gone.js");
    await expect(mcpHandshakeProbe(entry)).rejects.toThrow(`the server file is missing: ${entry}`);
    const found = await checked("MCP server handshake", { skipNetwork: true, mcpHandshake: true, probes: { mcpHandshake: () => mcpHandshakeProbe(entry) } });
    expect(found).toMatchObject({ status: "fail", exitCode: 1 });
    expect(found.printed).toContain("pixelcheck-mcp --version");
  });

  it("reads the version and the number of tools", async () => {
    const entry = script(`
      import { createInterface } from "node:readline";
      createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
        if (method === "initialize") reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "s", version: "7.1.0" } });
        if (method === "tools/list") reply({ tools: ["a", "b"].map((name) => ({ name, inputSchema: { type: "object" } })) });
      });
    `);
    expect(await mcpHandshakeProbe(entry)).toEqual({ version: "7.1.0", tools: 2 });
  });

  it("gives up on a server that starts and never answers, and stops it", async () => {
    const pidFile = path.join(folder, "pid");
    const entry = script(`
      import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      process.stdin.resume();
      process.stdin.on("end", () => process.exit(0));
    `);
    await expect(mcpHandshakeProbe(entry, 1_000)).rejects.toThrow("no handshake within 1 s");
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
  });
});

describe("the page the browser opens", () => {
  it("must be the test page, not whatever a browser shows instead", async () => {
    fake.title = "Your browser is managed";
    await expect(launchBrowserProbe(1_000)).rejects.toThrow('the test page loaded with title "Your browser is managed"');
    fake.title = "pixelcheck doctor";
    await expect(launchBrowserProbe(1_000)).resolves.toBeUndefined();
  });

  it("is not asked of a browser Playwright has no build of for this system", async () => {
    const found = await checked("WebKit binary", { skipNetwork: true });
    expect(found).toMatchObject({ status: "skip", message: "Playwright has no build of it for this system" });
  });

  it("is reported in one short line, however long the browser's error is", async () => {
    vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", folder);
    const { resolveHeadlessShell } = await import("../src/core/browser-install.js");
    const exe = resolveHeadlessShell()!.executablePath;
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, "");
    const fails = (err: unknown) =>
      checked("Browser launch", { skipNetwork: true, launchBrowser: true, probes: { launchBrowser: () => Promise.reject(err) } });
    const long = await fails(new Error(`\n  ${"missing library ".repeat(40)}\nsecond line`));
    expect(long.status).toBe("fail");
    expect(long.message).toMatch(/^failed: missing library .*…$/);
    expect(long.message.length).toBeLessThanOrEqual(210);
    expect(long.message).not.toContain("second line");
    expect((await fails("")).message).toBe("failed: unknown error");
  });
});
