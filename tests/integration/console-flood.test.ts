/**
 * A page that floods the console gets a reply of bounded size.
 *
 * A page in an error loop logs thousands of errors a second. `see` and
 * `act` returned every one: about 5 MB for one `see`, about 90 MB for a
 * 15-second `act`. They now return the first distinct errors and report
 * the full number in `errors_count`.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { see } from "../../src/core/primitives/see.js";
import { act } from "../../src/core/primitives/act.js";
import { CONSOLE_ERRORS_KEPT } from "../../src/core/console-errors.js";

// 100 errors of about 300 characters every 10 ms, all different, plus the
// same error over and over, as a component that fails on every render does.
const FLOOD = `<!doctype html>
<html><head><title>flood</title></head><body>
  <h1>Error loop</h1>
  <script>
    let n = 0;
    setInterval(() => {
      for (let i = 0; i < 100; i++) console.error("render failed " + "x".repeat(300) + " #" + n++);
      console.error("Maximum update depth exceeded");
    }, 10);
  </script>
</body></html>`;

let server: http.Server;
let base: string;
let workspace: string;

beforeAll(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "console-flood-"));
  server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(FLOOD);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("a page that floods the console", () => {
  it("see returns the first distinct errors and counts all of them", async () => {
    const r = await see({ url: base, artifactsRoot: workspace, timeoutMs: 15_000 });
    expect(r.status).toBe("ok");
    expect(r.console!.errors.length).toBeLessThanOrEqual(CONSOLE_ERRORS_KEPT);
    expect(r.console!.errors_count).toBeGreaterThan(r.console!.errors.length);
    expect(JSON.stringify(r.console).length).toBeLessThan(100_000);
  }, 60_000);

  it("act that waits on the page keeps its reply small", async () => {
    const r = await act({
      url: base,
      steps: [{ type: "wait", ms: 3_000 }],
      artifactsRoot: workspace,
      timeoutMs: 15_000,
    });
    expect(r.status).toBe("ok");
    expect(r.console!.errors.length).toBeLessThanOrEqual(CONSOLE_ERRORS_KEPT);
    expect(r.console!.errors_count).toBeGreaterThan(10_000);
    expect(JSON.stringify(r).length).toBeLessThan(200_000);
  }, 60_000);
});
