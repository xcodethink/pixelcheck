/**
 * A `goto` step works right after one that failed.
 *
 * Chromium's error page for the address that failed got in the way of the
 * next navigation, so a good address after a bad one failed every time.
 * Checked with a real browser, inside and outside the network guard.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { chromium } from "playwright";

import { act, type ActStep } from "../../src/core/primitives/act.js";
import { gotoChecked } from "../../src/core/net-guard/navigation.js";
import { runWithNetGuard } from "../../src/core/net-guard/scope.js";

let server: http.Server;
let good: string;
let workspace: string;
let hits = 0;

/** Chromium refuses this port itself, so nothing is contacted. */
const BAD = "http://127.0.0.1:1/";
const ROUNDS = 20;

beforeAll(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "goto-after-error-"));
  server = http.createServer((_req, res) => {
    hits++;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end("<!doctype html><title>fine</title><p>Fine</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  good = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(workspace, { recursive: true, force: true });
});

function run(round: (good: string) => ActStep[], rounds = ROUNDS) {
  const steps = Array.from({ length: rounds }, () => round(good)).flat();
  return act({ url: good, steps, artifactsRoot: workspace, waitFor: "domcontentloaded", stopOnError: false });
}

const badThenGood = (address: string): ActStep[] => [
  { type: "goto", url: BAD },
  { type: "goto", url: address },
];

describe("a good address right after a bad one", () => {
  for (const [where, call] of [
    ["outside the network guard", () => run(badThenGood)],
    [
      "inside the network guard",
      () =>
        runWithNetGuard({ allowPrivate: true, allowHosts: [], upstream: { noProxy: [] } }, () => run(badThenGood)).result,
    ],
  ] as const) {
    it(`opens every time, ${where}`, async () => {
      const before = hits;
      const r = await call();
      const failed = r.steps.filter((s) => s.index % 2 === 1 && s.status !== "ok").map((s) => s.error);
      expect(failed).toEqual([]);
      // The bad ones still fail, each in one try.
      const bad = r.steps.filter((s) => s.index % 2 === 0);
      expect(bad.every((s) => s.status === "error" && (s.error ?? "").includes("ERR_UNSAFE_PORT"))).toBe(true);
      // One request each: the good address is not asked for twice.
      expect(hits - before).toBe(ROUNDS + 1);
      expect(r.url_final).toBe(good);
    }, 120_000);
  }

  it("opens after two bad ones in a row", async () => {
    const r = await run((address) => [{ type: "goto", url: BAD }, ...badThenGood(address)], 10);
    expect(r.steps.map((s) => s.status)).toEqual(Array.from({ length: 10 }, () => ["error", "error", "ok"]).flat());
    expect(r.steps.filter((s) => s.index % 3 !== 2).every((s) => s.duration_ms < 1000)).toBe(true);
  }, 120_000);

  it("opens when the failure was not its own", async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      for (let i = 0; i < ROUNDS; i++) {
        // Straight through Playwright, which does not wait for the error page.
        await expect(page.goto(BAD)).rejects.toThrow("ERR_UNSAFE_PORT");
        const res = await gotoChecked(page, good, { waitUntil: "load", timeout: 10_000 });
        expect(res?.status()).toBe(200);
        expect(page.url()).toBe(good);
      }
    } finally {
      await browser.close();
    }
  }, 120_000);
});
