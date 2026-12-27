/**
 * A `scroll` or `press` step gives up when its time limit passes.
 *
 * `scroll` to an element ignored every limit: with `timeout_ms: 3000` on
 * the call or the step it waited Playwright's own 30 seconds for an element
 * that was not there. The `act` tool also dropped the step's own limit for
 * `scroll` and `press` (tests/act-step-fields.test.ts).
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";

import { act, type ActStep } from "../../src/core/primitives/act.js";

// The page stops answering a moment after the click: Playwright asks it once
// more when it has clicked, and would sometimes wait out the whole 4 seconds.
const PAGE = `<!doctype html><title>t</title><body>
  <p>Top</p><div style="height:3000px"></div><p id="below">Below</p>
  <button id="freeze" type="button" onclick="setTimeout(() => { const end = Date.now() + 4000; while (Date.now() < end); }, 300)">Freeze</button>
</body>`;

let server: http.Server;
let base: string;
let workspace: string;

beforeAll(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "act-step-timeouts-"));
  server = http.createServer((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(workspace, { recursive: true, force: true });
});

async function run(steps: ActStep[], timeoutMs?: number) {
  const r = await act({ url: base, steps, artifactsRoot: workspace, waitFor: "domcontentloaded", timeoutMs });
  return r.steps;
}

describe("a step's time limit", () => {
  it("ends a scroll to an element that is not there", async () => {
    const [step] = await run([{ type: "scroll", selector: "#missing", timeout_ms: 500 }]);
    expect(step!.status).toBe("error");
    expect(step!.error).toContain("#missing");
    expect(step!.duration_ms).toBeLessThan(2000);
  }, 60_000);

  it("ends it at the call's limit when the step has none", async () => {
    const [step] = await run([{ type: "scroll", selector: "#missing" }], 1500);
    expect(step!.status).toBe("error");
    expect(step!.duration_ms).toBeGreaterThan(1000);
    expect(step!.duration_ms).toBeLessThan(3000);
  }, 60_000);

  it("ends a press on an element that is not there", async () => {
    const [step] = await run([{ type: "press", key: "Enter", selector: "#missing", timeout_ms: 500 }]);
    expect(step!.status).toBe("error");
    expect(step!.duration_ms).toBeLessThan(2000);
  }, 60_000);

  it("ends a scroll by pixels on a page that does not answer", async () => {
    const steps = await run([
      { type: "click", selector: "#freeze" },
      { type: "wait", ms: 500 },
      { type: "scroll", delta_y: 100, timeout_ms: 500 },
    ]);
    expect(steps.map((s) => s.status)).toEqual(["ok", "ok", "error"]);
    expect(steps[2]!.duration_ms).toBeLessThan(2000);
  }, 60_000);

  it("says that the page does not answer, not that a field which is there is missing", async () => {
    const steps = await run([
      { type: "click", selector: "#freeze" },
      { type: "wait", ms: 500 },
      { type: "press", key: "Enter", selector: "#below", timeout_ms: 500 },
    ]);
    expect(steps[2]!.error).toMatch(/^The page did not answer within 1 s while looking for #below: it is busy running a script/);
  }, 60_000);

  it("still says so of one that is missing", async () => {
    const [step] = await run([{ type: "press", key: "Enter", selector: "#missing", timeout_ms: 500 }]);
    expect(step!.error).toMatch(/^No element matches #missing after 500 ms/);
  }, 60_000);

  it("still scrolls to an element that is there", async () => {
    const [step] = await run([{ type: "scroll", selector: "#below", timeout_ms: 1000 }]);
    expect(step!.status).toBe("ok");
  }, 60_000);
});
