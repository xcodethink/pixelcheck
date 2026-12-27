/**
 * The MCP server must start however `pixelcheck-mcp` is launched.
 *
 * npm installs the command on macOS and Linux as a symlink
 * (`node_modules/.bin/pixelcheck-mcp` → `../pixelcheck/dist/mcp/server.js`),
 * and the MCP Registry entry launches it as `npx -p pixelcheck pixelcheck-mcp`,
 * which goes through the same link. Node keeps the link path in
 * `process.argv[1]` but names the main module by its real path. The entry
 * check compared the two and the server exited 0 without answering, while
 * the existing stdio end-to-end test launched `dist/mcp/server.js` by its
 * real path and never saw it.
 *
 * These tests start the real server over stdio and send `initialize`.
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isEntryPoint } from "../src/core/entry-point.js";

const SERVER = resolve(__dirname, "../src/mcp/server.ts");
const POSIX = process.platform !== "win32";

const INITIALIZE =
  JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "entry-point-test", version: "0" },
    },
  }) + "\n";

/** Launch `entry` under tsx, send `initialize`, close stdin, return the run. */
function startServer(entry: string): ReturnType<typeof spawnSync> {
  const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
  return spawnSync(process.execPath, [tsxCli, entry], {
    input: INITIALIZE,
    encoding: "utf8",
    timeout: 45_000,
    env: { ...process.env, PIXELCHECK_LOG_LEVEL: "error" },
  });
}

function expectInitialized(r: ReturnType<typeof spawnSync>): void {
  const detail = `status: ${r.status}\nsignal: ${r.signal}\nstdout: ${String(r.stdout)}\nstderr: ${String(r.stderr).slice(0, 2000)}`;
  expect(String(r.stdout), detail).toContain('"serverInfo"');
  expect(String(r.stdout), detail).toContain('"name":"pixelcheck"');
}

describe("isEntryPoint", () => {
  const url = pathToFileURL(SERVER).href;

  it("matches the module's own path", () => {
    expect(isEntryPoint(url, SERVER)).toBe(true);
  });

  it("does not match another file, a missing file, or no path", () => {
    expect(isEntryPoint(url, resolve(__dirname, "../src/cli.ts"))).toBe(false);
    expect(isEntryPoint(url, resolve(__dirname, "no-such-file.ts"))).toBe(false);
    expect(isEntryPoint(url, undefined)).toBe(false);
    expect(isEntryPoint(url, "")).toBe(false);
  });

  it.skipIf(!POSIX)("matches a symlink to the module, as npm installs the command", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp entry "));
    try {
      const link = join(dir, "pixelcheck-mcp");
      symlinkSync(SERVER, link);
      expect(isEntryPoint(url, link)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("starting the MCP server over stdio", () => {
  it("answers initialize when launched by its real path", { timeout: 60_000 }, () => {
    expectInitialized(startServer(SERVER));
  });

  it.skipIf(!POSIX)(
    "answers initialize when launched through a symlink, as npm and npx run it",
    { timeout: 60_000 },
    () => {
      const dir = mkdtempSync(join(tmpdir(), "mcp entry "));
      try {
        const link = join(dir, "pixelcheck-mcp");
        symlinkSync(SERVER, link);
        expectInitialized(startServer(link));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
