/**
 * The report on where the time to the largest paint went: how one load is
 * split, which load is reported, and what a diagnosis does when a load
 * fails. tests/integration/lcp-breakdown.test.ts measures real pages.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Page } from "playwright";

import { emptySignal } from "../src/agent/signals/performance.js";
import { lcpBreakdown, middleLoad, readLoadTimings, type LoadTimings } from "../src/core/lcp-breakdown.js";
import { requestDiagnose, serializeDiagnosticsForPrompt, type DiagnoseMaterial } from "../src/core/primitives/diagnose.js";
import type { SeeOptions, SeeResult } from "../src/core/primitives/see.js";
import { openJudgement } from "../src/core/judgement/store.js";
import { LcpBreakdownSchema, RESULT_SCHEMA_VERSION, type JudgementRequest } from "../src/core/result-schema.js";

const HERO = "https://shop.example/hero.jpg";

const request = (url: string, start: number, end: number, more: Partial<LoadTimings["requests"][number]> = {}) => ({
  url, start, sent: start, end, blocksRendering: false, ...more,
});

const load = (change: Partial<LoadTimings> = {}): LoadTimings => ({
  lcp: 2000, element: "main > img.hero", url: HERO, firstByte: 100, loaded: 1900,
  requests: [request(HERO, 400, 1500)], scripts: [], readAt: 4000, ...change,
});

describe("one load, in four parts", () => {
  const parts = (l: LoadTimings) => {
    const { first_byte_ms, load_delay_ms, load_duration_ms, render_delay_ms, slowest_part } = lcpBreakdown([l]);
    return [first_byte_ms, load_delay_ms, load_duration_ms, render_delay_ms, slowest_part];
  };

  it("splits a picture's time at the server's answer, its request and its arrival", () => {
    expect(parts(load())).toEqual([100, 300, 1100, 500, "load_duration"]);
  });

  it("adds up to the whole when every moment has a fraction", () => {
    const [a, b, c, d] = parts(load({ lcp: 1000.6, firstByte: 100.5, requests: [request(HERO, 200.5, 700.5)] })) as number[];
    expect(a! + b! + c! + d!).toBe(1001);
  });

  it("counts all of a text's time after the server's answer as render delay", () => {
    expect(parts(load({ url: "", element: "p" }))).toEqual([100, 0, 0, 1900, "render_delay"]);
  });

  it("does the same for a picture that is in the page itself, and does not repeat it as an address", () => {
    const inline = load({ url: "data:image/png;base64,AAAA" });
    expect(parts(inline)).toEqual([100, 0, 0, 1900, "render_delay"]);
    expect(lcpBreakdown([inline])).not.toHaveProperty("url");
  });

  it("has no negative part for a picture asked for before the answer started, or drawn before all of it arrived", () => {
    expect(parts(load({ firstByte: 500, requests: [request(HERO, 200, 900)] }))).toEqual([500, 0, 400, 1100, "render_delay"]);
    expect(parts(load({ requests: [request(HERO, 400, 9000)] }))).toEqual([100, 300, 1600, 0, "load_duration"]);
  });

  it("uses the start of a request whose sending the browser does not tell", () => {
    expect(parts(load({ requests: [request(HERO, 400, 1500, { sent: 0 })] }))[1]).toBe(300);
  });

  it("finds the file of an address with a #part", () => {
    const icon = "https://shop.example/icons.svg";
    expect(parts(load({ url: `${icon}#cart`, requests: [request(icon, 400, 1500)] }))[2]).toBe(1100);
  });

  it("leaves the parts out, and keeps the rest, when the browser did not time the answer or the file", () => {
    for (const untimed of [load({ firstByte: null }), load({ requests: [] })]) {
      const report = lcpBreakdown([untimed]);
      expect(report).toMatchObject({ lcp_ms: 2000, element: "main > img.hero", url: HERO });
      for (const key of ["first_byte_ms", "load_delay_ms", "load_duration_ms", "render_delay_ms", "slowest_part"]) {
        expect(report).not.toHaveProperty(key);
      }
      LcpBreakdownSchema.parse(report);
    }
  });
});

describe("what else held the page up", () => {
  const slow = (change: Partial<LoadTimings>) => lcpBreakdown([load(change)]).slow;
  const js = "https://shop.example/app.js";

  it("is what ended before the largest paint and took 50 ms or more, slowest first, without the element's own file", () => {
    expect(slow({
      requests: [
        request(HERO, 400, 1500),
        request("https://shop.example/quick.js", 100, 149),
        request("https://shop.example/slow.css", 100, 900, { blocksRendering: true }),
        request("https://shop.example/api", 100, 1100),
        request("https://stats.example/after", 100, 2001),
        request("data:text/css,a", 100, 900),
      ],
    })).toEqual([
      { kind: "request", url: "https://shop.example/api", ms: 1000 },
      { kind: "request", url: "https://shop.example/slow.css", ms: 800, blocks_rendering: true },
    ]);
  });

  it("adds up what one script ran for, until the page had loaded", () => {
    const run = (start: number, ms: number, url = js) => ({ url, start, ms });
    expect(slow({ requests: [], scripts: [run(100, 30), run(300, 40), run(2500, 400), run(150, 49, "https://shop.example/other.js"), run(1, 90, "extension://x")] }))
      .toEqual([{ kind: "script", url: js, ms: 70 }]);
    expect(slow({ requests: [], loaded: 3000, scripts: [run(100, 30), run(2500, 400)] })).toEqual([{ kind: "script", url: js, ms: 430 }]);
  });

  it("is at most five, with the credentials of their addresses removed and long ones cut", () => {
    const many = Array.from({ length: 9 }, (_, i) => request(`https://shop.example/${i}?api_key=abcdef0123456789&${"x".repeat(400)}`, 0, 100 + i));
    const listed = slow({ requests: many });
    expect(listed.map((s) => s.ms)).toEqual([108, 107, 106, 105, 104]);
    expect(JSON.stringify(listed)).not.toContain("abcdef0123456789");
    for (const { url } of listed) expect(url.length).toBeLessThanOrEqual(301);
  });
});

describe("which load is reported", () => {
  const lcps = (...ms: number[]) => ms.map((lcp) => load({ lcp, url: "" }));

  it("is the one in the middle, and the faster of two", () => {
    expect(middleLoad(lcps(3000, 1000, 2000))).toBe(2);
    expect(middleLoad(lcps(3000, 1000))).toBe(1);
    expect(middleLoad(lcps(3000))).toBe(0);
    expect(middleLoad([])).toBe(-1);
    expect(lcpBreakdown(lcps(3000, 1000, 2000))).toMatchObject({ loads: 3, lcp_ms: 2000, lcp_ms_of_loads: [3000, 1000, 2000] });
  });

  it("is said, with what the numbers are not", () => {
    expect(lcpBreakdown(lcps(1, 2, 3)).note).toBe("The middle of 3 loads, measured on this machine; not what visitors on other devices and networks get.");
    expect(lcpBreakdown(lcps(1, 2)).note).toMatch(/^The faster of 2 loads, measured on this machine;/);
    expect(lcpBreakdown(lcps(1)).note).toMatch(/^Measured in 1 load on this machine;/);
  });
});

describe("reading a load", () => {
  const page = (...answers: unknown[]) => {
    const evaluate = vi.fn();
    for (const answer of answers) evaluate.mockResolvedValueOnce(answer);
    return { evaluate, waitForTimeout: vi.fn(async () => undefined) };
  };
  const read = (p: object, earlier?: LoadTimings) => readLoadTimings(p as unknown as Page, earlier);

  it("keeps only what has the right type: scripts of the page can change what the browser answers", async () => {
    const good = request(HERO, 1, 2);
    const timings = await read(page({
      lcp: 900, element: "x".repeat(999), url: 5, firstByte: "soon", loaded: Number.NaN, readAt: -1,
      requests: [good, null, { ...good, end: 0 }, { ...good, start: "1" }, { ...good, url: {} }],
      scripts: "none",
    }));
    expect(timings).toEqual({ lcp: 900, element: "x".repeat(160), url: "", firstByte: null, loaded: 0, readAt: 0, requests: [good], scripts: [] });
  });

  it("is nothing for a page without a largest paint, and for one that cannot be read", async () => {
    for (const none of [null, undefined, {}, { lcp: 0 }, { lcp: "900" }, { lcp: Infinity }]) expect(await read(page(none))).toBeUndefined();
    expect(await read({ evaluate: async () => { throw new Error("Target closed"); } })).toBeUndefined();
  });

  it("gives a load as long as an earlier one had to show its largest paint", async () => {
    const waited = async (age: number, earlier: LoadTimings) => {
      const p = page(age, { lcp: 5 });
      expect((await read(p, earlier))?.lcp).toBe(5);
      return p.waitForTimeout.mock.calls.flat();
    };
    expect(await waited(1000, load({ lcp: 900, readAt: 4000 }))).toEqual([1300]);
    expect(await waited(1000, load({ lcp: 900, readAt: 1200 }))).toEqual([200]);
    expect(await waited(5000, load({ lcp: 900, readAt: 4000 }))).toEqual([]);
  });
});

describe("the loads of a diagnosis", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lcp-loads-"));
    vi.stubEnv("PIXELCHECK_HOME", dir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** `see`, whose loads have these LCPs in turn; "fails" for one that does not open. */
  function seeing(lcps: Array<number | "fails">, more: Partial<SeeResult> = {}) {
    const calls: SeeOptions[] = [];
    const png = path.join(dir, "page.png");
    fs.writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"));
    const see = async (opts: SeeOptions): Promise<SeeResult> => {
      const lcp = lcps[calls.length] ?? "fails";
      calls.push(opts);
      const run = path.join(opts.artifactsRoot!, `load-${calls.length}`);
      fs.mkdirSync(run, { recursive: true });
      const failed = lcp === "fails";
      const answers = [...(calls.length > 1 ? [99_999] : []), failed ? null : load({ lcp, url: "" })];
      if (!failed) await opts._read?.({ evaluate: async () => answers.shift(), waitForTimeout: async () => undefined } as unknown as Page);
      return {
        schema_version: RESULT_SCHEMA_VERSION, url_input: opts.url, url_final: opts.url, title: "Shop", loaded_at: "2026-01-01T00:00:00.000Z",
        status: failed ? "error" : "ok", dom: null, console: null, screenshot: { path: png, sha256: "0" }, note: null,
        persona_id: "p", artifacts_dir: run, cost_usd: 0, duration_ms: 1,
        diagnostics: { collected_at: "always", performance: { ...emptySignal(), lcp_ms: failed ? null : lcp, load_ms: calls.length * 10, cls: calls.length } },
        ...more,
      };
    };
    return { see: see as NonNullable<Parameters<typeof requestDiagnose>[0]["_see"]>, calls };
  }

  async function performanceOf(lcps: Array<number | "fails">, opts: { loads?: number } = {}, more: Partial<SeeResult> = {}) {
    const { see, calls } = seeing(lcps, more);
    const asked = (await requestDiagnose({ url: "https://shop.example/", _see: see, ...opts })) as JudgementRequest;
    expect(asked.status).toBe("awaiting_judgement");
    const { diagnostics, artifacts_dir } = openJudgement<DiagnoseMaterial>("diagnose", asked.judgement_id).material.subject;
    expect(fs.existsSync(path.join(artifacts_dir, "loads"))).toBe(false);
    return { performance: diagnostics!.performance!, calls };
  }

  it("gives the times of the middle load, and the layout shift of the one that was looked at", async () => {
    const { performance, calls } = await performanceOf([3000, 1000, 2000]);
    expect(performance).toMatchObject({ lcp_ms: 2000, load_ms: 30, cls: 1, lcp_breakdown: { loads: 3, lcp_ms: 2000 } });
    expect(calls.map((c) => c.fullPage)).toEqual([true, false, false]);
  });

  it("is a full diagnosis when a later load fails, with the loads there were", async () => {
    const { performance, calls } = await performanceOf([3000, "fails", 2000]);
    expect(performance.lcp_breakdown).toMatchObject({ loads: 1, lcp_ms: 3000 });
    expect(calls).toHaveLength(2);
  });

  it("loads the page as often as asked, from 1 to 5 times", async () => {
    for (const [asked, made] of [[1, 1], [2, 2], [0, 1], [99, 5], [Number.NaN, 3]] as const) {
      const { performance } = await performanceOf([1, 2, 3, 4, 5, 6, 7], { loads: asked });
      expect(performance.lcp_breakdown?.loads).toBe(made);
    }
  });

  it("does not load again a page that keeps visitors out", async () => {
    const { performance, calls } = await performanceOf([3000, 1000, 2000], {}, { page_problem: { kind: "captcha", message: "A CAPTCHA." } as never });
    expect(calls).toHaveLength(1);
    expect(performance).not.toHaveProperty("lcp_breakdown");
  });

  it("puts each part on a line the judge can cite, and marks the slowest", () => {
    const breakdown = lcpBreakdown([load({ requests: [request(HERO, 400, 1500), request("https://shop.example/a.css", 0, 300, { blocksRendering: true })] })]);
    const lines = serializeDiagnosticsForPrompt({ collected_at: "always", performance: { ...emptySignal(), lcp_breakdown: breakdown } });
    const at = "/diagnostics/performance/lcp_breakdown";
    expect(lines).toContain(`${at}/load_duration_ms = 1100  (its download)  <- most of the LCP`);
    expect(lines).toContain(`${at}/element = "main > img.hero"`);
    expect(lines).toContain(`${at}/url = ${HERO}`);
    expect(lines).toContain("  - request 300 ms https://shop.example/a.css (nothing is drawn until it has ended)");
    expect(lines.match(/most of the LCP/g)).toHaveLength(1);
  });
});
