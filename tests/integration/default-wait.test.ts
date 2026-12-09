/**
 * The default page wait with real Chromium: `load`, then up to 3 s for the
 * page to settle.
 *
 * - A page that polls the server every 200 ms never goes network-idle. The
 *   old default (`networkidle`) timed out on it; the default now opens it,
 *   and does not flag it, because its content is complete.
 * - A page that renders its content 1.2 s after load is captured with the
 *   content. The old default captured the loading placeholder.
 * - A page whose loading indicator never clears is captured within the
 *   budget and flagged `may_still_be_loading: true`.
 * - An explicit `wait_for` keeps its meaning: `networkidle` still times out
 *   on the polling page, and `load` captures the placeholder unflagged.
 *
 * `act` uses the same default for its first navigation. `extract`'s real
 * opener needs a model, so its use of the default is covered by the unit
 * tests (tests/default-wait.test.ts).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { see } from "../../src/core/primitives/see.js";
import { act } from "../../src/core/primitives/act.js";
import { startFixtureServer, type FixtureServer } from "../fixtures/test-site/server.js";

let fixture: FixtureServer;
let workspace: string;

beforeAll(async () => {
  fixture = await startFixtureServer();
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "default-wait-"));
}, 60_000);

afterAll(async () => {
  await fixture?.close().catch(() => {});
  fs.rmSync(workspace, { recursive: true, force: true });
});

const page = (file: string) => `${fixture.url}/wait/${file}`;

describe("see with the default wait", () => {
  it("opens a page that keeps polling, without flagging it", async () => {
    const r = await see({ url: page("busy.html"), artifactsRoot: workspace, timeoutMs: 8_000 });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe("ok");
    expect(r.title).toBe("AV Fixture — Busy page");
    expect("may_still_be_loading" in r).toBe(false);
    // load, plus at most the 3 s budget, with room for a slow machine.
    expect(r.duration_ms).toBeLessThan(7_000);
  }, 30_000);

  it("waits for content that renders after load", async () => {
    const r = await see({ url: page("late-content.html"), artifactsRoot: workspace, timeoutMs: 8_000 });
    expect(r.status).toBe("ok");
    expect(r.dom?.text_excerpt).toContain("Quarterly revenue grew 12 percent.");
    expect(r.dom?.text_excerpt ?? "").not.toContain("Loading…");
    expect("may_still_be_loading" in r).toBe(false);
  }, 30_000);

  it("flags a page whose loading indicator never clears, within the budget", async () => {
    const r = await see({ url: page("never-loads.html"), artifactsRoot: workspace, timeoutMs: 8_000 });
    expect(r.status).toBe("ok");
    expect(r.may_still_be_loading).toBe(true);
    expect(r.duration_ms).toBeLessThan(7_000);
  }, 30_000);

  it("flags a skeleton screen that never clears", async () => {
    const r = await see({ url: page("skeleton-stays.html"), artifactsRoot: workspace, timeoutMs: 8_000 });
    expect(r.status).toBe("ok");
    expect(r.may_still_be_loading).toBe(true);
  }, 30_000);

  it("does not flag a finished page whose markup only resembles loading indicators", async () => {
    // Placeholder-text utilities on inputs, a number input with a spinner
    // class, spinners and a skeleton kept hidden, a determinate progress bar.
    const r = await see({ url: page("finished-form.html"), artifactsRoot: workspace, timeoutMs: 8_000 });
    expect(r.status).toBe("ok");
    expect(r.dom?.text_excerpt).toContain("We reply within one business day.");
    expect("may_still_be_loading" in r).toBe(false);
  }, 30_000);
});

describe("see with an explicit wait_for keeps its meaning", () => {
  it("networkidle still times out on a page that keeps polling", async () => {
    const r = await see({
      url: page("busy.html"),
      waitFor: "networkidle",
      artifactsRoot: workspace,
      timeoutMs: 3_000,
    });
    expect(r.status).toBe("error");
    expect(r.error).toMatch(/timed out after 3000 ms|Timeout 3000ms exceeded/);
  }, 30_000);

  it("load captures right away, placeholder included, and does not flag", async () => {
    const r = await see({
      url: page("late-content.html"),
      waitFor: "load",
      artifactsRoot: workspace,
      timeoutMs: 8_000,
    });
    expect(r.status).toBe("ok");
    expect(r.dom?.text_excerpt).toContain("Loading…");
    expect("may_still_be_loading" in r).toBe(false);
  }, 30_000);
});

describe("act with the default wait on its first navigation", () => {
  it("opens a page that keeps polling", async () => {
    const r = await act({
      url: page("busy.html"),
      steps: [{ type: "wait", ms: 0 }],
      artifactsRoot: workspace,
      timeoutMs: 8_000,
    });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe("ok");
    expect("may_still_be_loading" in r).toBe(false);
  }, 30_000);

  it("flags a page whose loading indicator never clears", async () => {
    const r = await act({
      url: page("never-loads.html"),
      steps: [{ type: "wait", ms: 0 }],
      artifactsRoot: workspace,
      timeoutMs: 8_000,
    });
    expect(r.status).toBe("ok");
    expect(r.may_still_be_loading).toBe(true);
  }, 30_000);
});
