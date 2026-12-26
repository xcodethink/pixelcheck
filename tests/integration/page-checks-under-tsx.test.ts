/**
 * The page-settle, page-stability, block-page and whitebox modules loaded the way
 * `npm run audit` and the other tsx entry points load them.
 *
 * tsx compiles with esbuild's keepNames, which wraps a function assigned to a
 * name in `__name(...)`. These checks run inside `page.evaluate`, in the page,
 * where `__name` does not exist: one such helper makes the whole check throw.
 * Each caller treats a throw as "nothing to wait for" or "nothing stored", so
 * the result was wrong without an error: a page showing a spinner or only
 * "Loading..." was taken as ready, and the storage snapshot was empty. The
 * published build (tsc) and this test runner add no wrapper, so the other
 * tests cannot see it; only a module loaded through tsx does.
 *
 * Each check is run on a page where it must answer "not ready" or find a
 * stored key, and on a plain page where it must answer "ready".
 */

import { it, expect, beforeAll, afterAll } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import { tsImport } from "tsx/esm/api";

type SettleModule = typeof import("../../src/core/page-settle.js");
type StabilityModule = typeof import("../../src/core/page-stability.js");
type BlockPageModule = typeof import("../../src/core/block-page.js");
type WhiteboxModule = typeof import("../../src/core/whitebox-collector.js");

const ORIGIN = "http://pixelcheck.test";

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
});

/** A page at ORIGIN serving `body`, so that it has storage of its own. */
async function pageWith(body: string): Promise<Page> {
  const page = await browser.newPage();
  await page.route(`${ORIGIN}/**`, (route) =>
    route.fulfill({ contentType: "text/html", body: `<!doctype html><html><body>${body}</body></html>` }),
  );
  await page.goto(`${ORIGIN}/`);
  return page;
}

it("waits for a loading indicator when loaded through tsx", async () => {
  const mod = (await tsImport("../../src/core/page-stability.ts", import.meta.url)) as StabilityModule;
  const busy = await pageWith(`<main><div aria-busy="true">Fetching plans</div></main>`);
  const plain = await pageWith(`<main><h1>Plans</h1><p>Pick the plan that fits your team.</p></main>`);
  try {
    const opts = { timeout: 1500, contentReadyTimeout: 300 };
    expect((await mod.waitForPageStable(busy, opts)).contentReady).toBe(false);
    expect((await mod.waitForPageStable(plain, opts)).contentReady).toBe(true);
  } finally {
    await busy.close();
    await plain.close();
  }
});

it("does not take a page showing only a loading message as settled when loaded through tsx", async () => {
  const mod = (await tsImport("../../src/core/page-settle.ts", import.meta.url)) as SettleModule;
  const loading = await pageWith(`<p>Loading...</p>`);
  const plain = await pageWith(`<main><h1>Plans</h1><p>Pick the plan that fits your team.</p></main>`);
  try {
    expect(await mod.settleAfterLoad(loading)).toBe(false);
    expect(await mod.settleAfterLoad(plain)).toBe(true);
  } finally {
    await loading.close();
    await plain.close();
  }
});

it("tells a blank page when loaded through tsx", async () => {
  const mod = (await tsImport("../../src/core/block-page.ts", import.meta.url)) as BlockPageModule;
  const blank = await pageWith(`<div id="app"></div>`);
  const plain = await pageWith(`<p>Plans</p>`);
  try {
    const findings = { stillLoading: false, consoleErrors: [] };
    expect((await mod.findPageProblem(blank, findings))?.kind).toBe("blank");
    expect(await mod.findPageProblem(plain, findings)).toBeUndefined();
    expect((await mod.readSigns(plain))?.textLength).toBe(5);
  } finally {
    await blank.close();
    await plain.close();
  }
});

it("reads the page's storage when loaded through tsx", async () => {
  const mod = (await tsImport("../../src/core/whitebox-collector.ts", import.meta.url)) as WhiteboxModule;
  const page = await pageWith(`<p>Plans</p>`);
  try {
    await page.evaluate(() => {
      localStorage.setItem("plan", "team");
      sessionStorage.setItem("step", "2");
    });
    const collector = new mod.WhiteboxCollector(page.context(), page, { rawValues: false });
    const data = await collector.collect();
    expect(data.storage.local_storage).toEqual({ plan: "[REDACTED:4]" });
    expect(data.storage.session_storage).toEqual({ step: "[REDACTED:1]" });
  } finally {
    await page.close();
  }
});
