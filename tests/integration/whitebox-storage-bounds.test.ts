/**
 * A page that floods its storage gets a bounded diagnostics block.
 *
 * Writing many long keys made a `see` reply with diagnostics tens of
 * megabytes. The collector now keeps at most STORAGE_KEY_CAP keys per area,
 * each cut to STORAGE_KEY_MAX_CHARS characters, and the key count says how
 * many there were. That the page cannot write text where a value is said
 * to be redacted is checked on the collector's input in
 * tests/page-diagnostics-bounds.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";
import { STORAGE_KEY_CAP, STORAGE_KEY_MAX_CHARS, WhiteboxCollector } from "../../src/core/whitebox-collector.js";

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
}, 60_000);

afterAll(async () => {
  await browser?.close().catch(() => {});
});

async function session() {
  const context = await browser.newContext();
  await context.route(/https:\/\/example\.com/, (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "<title>Example</title><h1>Example</h1>" }),
  );
  const page = await context.newPage();
  const collector = new WhiteboxCollector(context, page);
  collector.attach();
  return { context, page, collector };
}

describe("WhiteboxCollector — a page that floods its storage", () => {
  it("keeps a bounded number of keys and says how many there were", async () => {
    const { context, page, collector } = await session();
    try {
      await page.goto("https://example.com/");
      await page.evaluate(() => {
        for (let i = 0; i < 1000; i++) localStorage.setItem(`${i}-${"k".repeat(300)}`, "v");
      });
      const data = await collector.collect();
      const keys = Object.keys(data.storage.local_storage);
      expect(keys).toHaveLength(STORAGE_KEY_CAP);
      for (const key of keys) expect(key.length).toBeLessThanOrEqual(STORAGE_KEY_MAX_CHARS + 1);
      expect(data.storage.local_storage_keys).toBe(1000);
    } finally {
      await context.close();
    }
  }, 30_000);
});
