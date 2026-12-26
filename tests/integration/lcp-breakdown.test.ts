/**
 * Where the time to the largest paint went, measured with a real browser on
 * pages that are each slow in one known place.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";

import sharp from "sharp";

import { answerDiagnose, requestDiagnose, type DiagnoseMaterial } from "../../src/core/primitives/diagnose.js";
import { openJudgement } from "../../src/core/judgement/store.js";
import { DiagnoseResultSchema, type JudgementRequest } from "../../src/core/result-schema.js";

const SLOW_MS = 900;
const HERO = '<img class="hero" src="/hero.png" width="900" height="600" alt="">';
const BIG_TEXT = '<p class="lead" style="font-size:70px">The words a visitor came to this page to read, in large letters</p>';

/** Each page, the part of its LCP that is slow, and what else has to be right about the report. */
const PAGES = {
  "/server": { slow: "first_byte", html: `<main>${HERO}</main>` },
  "/found-late": {
    slow: "load_delay",
    html: `<main></main><script>setTimeout(() => { document.querySelector("main").innerHTML = ${JSON.stringify(HERO)}; }, ${SLOW_MS})</script>`,
  },
  "/download": { slow: "load_duration", html: `<main>${HERO.replace("hero.png", "slow-hero.png")}</main>` },
  "/drawn-late": {
    slow: "render_delay",
    html: `<main></main><script>fetch("/api/words?token=abcdef0123456789").then((r) => r.text()).then((t) => { document.querySelector("main").innerHTML = t; })</script>`,
  },
  "/held-up": {
    slow: "render_delay",
    html: `<link rel="stylesheet" href="/slow.css"><main>${BIG_TEXT}</main><script src="/busy.js"></script>`,
  },
} as const;

let server: http.Server;
let base: string;
let home: string;
let hero: Buffer;
const opened = new Map<string, number>();

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "lcp-breakdown-"));
  vi.stubEnv("PIXELCHECK_HOME", home);
  // The browser leaves a picture with little in it out of the count.
  hero = await sharp(crypto.randomBytes(300 * 200 * 3), { raw: { width: 300, height: 200, channels: 3 } }).png().toBuffer();
  server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url ?? "/", "http://x");
    const later = (send: () => void): void => void setTimeout(send, SLOW_MS);
    if (pathname === "/hero.png") return void res.setHeader("content-type", "image/png").end(hero);
    if (pathname === "/slow-hero.png") {
      res.setHeader("content-type", "image/png");
      res.write(hero.subarray(0, 2000));
      return later(() => res.end(hero.subarray(2000)));
    }
    if (pathname === "/api/words") return later(() => res.end(BIG_TEXT));
    if (pathname === "/slow.css") return later(() => res.setHeader("content-type", "text/css").end("main { color: #123 }"));
    if (pathname === "/busy.js") {
      return void res.setHeader("content-type", "text/javascript").end("const t = performance.now(); while (performance.now() - t < 200);");
    }
    const page = PAGES[pathname as keyof typeof PAGES];
    if (!page) return void res.writeHead(404).end();
    opened.set(pathname, (opened.get(pathname) ?? 0) + 1);
    const send = (): void => void res.setHeader("content-type", "text/html; charset=utf-8").end(`<!doctype html><title>Page</title>${page.html}`);
    return pathname === "/server" ? later(send) : send();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(home, { recursive: true, force: true });
});

/** Diagnose a page as an AI without a key would, and answer that nothing is wrong. */
async function diagnosed(pathname: string) {
  const asked = (await requestDiagnose({ url: base + pathname })) as JudgementRequest;
  expect(asked.status).toBe("awaiting_judgement");
  const { material } = openJudgement<DiagnoseMaterial>("diagnose", asked.judgement_id);
  const verdicts = asked.criteria.map((c) => ({ criterion_id: c.id, score: 8, rationale: "It looks right." }));
  const result = answerDiagnose(material, { executive_summary: "Nothing is wrong.", visual_verdicts: verdicts, findings: [] });
  DiagnoseResultSchema.parse(result);
  return { asked, result, performance: result.diagnostics!.performance! };
}

describe("where the time to the largest paint went", () => {
  for (const [pathname, { slow }] of Object.entries(PAGES)) {
    it(`${pathname}: most of it is ${slow.replace("_", " ")}`, async () => {
      const { asked, result, performance } = await diagnosed(pathname);
      const lcp = performance.lcp_breakdown!;
      expect(lcp).toMatchObject({ loads: 3, slowest_part: slow });
      expect(opened.get(pathname)).toBe(3);

      const { first_byte_ms, load_delay_ms, load_duration_ms, render_delay_ms } = lcp;
      expect(first_byte_ms! + load_delay_ms! + load_duration_ms! + render_delay_ms!).toBe(lcp.lcp_ms);
      expect(lcp[`${slow}_ms`]).toBeGreaterThanOrEqual(SLOW_MS - 100);

      // The headline number is that of the same load, the one in the middle.
      expect(Math.round(performance.lcp_ms!)).toBe(lcp.lcp_ms);
      expect([...lcp.lcp_ms_of_loads].sort((a, b) => a - b)[1]).toBe(lcp.lcp_ms);

      expect(asked.measurements).toContain(`/diagnostics/performance/lcp_breakdown/${slow}_ms = ${lcp[`${slow}_ms`]}`);
      // Nothing is left of the loads that were only timed.
      expect(fs.existsSync(path.join(result.artifacts_dir, "loads"))).toBe(false);
    });
  }

  it("names the element and its file, or no file for text", async () => {
    const picture = (await diagnosed("/download")).performance.lcp_breakdown!;
    expect(picture.element).toBe("html > body > main > img.hero");
    expect(picture.url).toBe(`${base}/slow-hero.png`);
    expect(picture.slow).toEqual([]);

    const words = (await diagnosed("/drawn-late")).performance.lcp_breakdown!;
    expect(words.element).toBe("html > body > main > p.lead");
    expect(words).not.toHaveProperty("url");
  });

  it("names the request the page waited for, without its token, and the style sheet and script that held it up", async () => {
    const waited = (await diagnosed("/drawn-late")).performance.lcp_breakdown!;
    expect(waited.slow).toHaveLength(1);
    expect(waited.slow[0]).toMatchObject({ kind: "request" });
    expect(waited.slow[0]!.url).toContain("/api/words?token=");
    expect(JSON.stringify(waited)).not.toContain("abcdef0123456789");
    expect(waited.slow[0]!.ms).toBeGreaterThanOrEqual(SLOW_MS - 50);

    const held = (await diagnosed("/held-up")).performance.lcp_breakdown!;
    expect(held.slow[0]).toMatchObject({ kind: "request", url: `${base}/slow.css`, blocks_rendering: true });
    const script = held.slow.find((s) => s.kind === "script")!;
    expect(script.url).toBe(`${base}/busy.js`);
    expect(script.ms).toBeGreaterThanOrEqual(180);
  });
});
