/**
 * WhiteboxCollector — unit tests against a real Playwright browser
 * (no LLM calls). Exercises:
 *   - popup tracking (capture + cap + last_seen_url)
 *   - network log (success + failure + truncation)
 *   - cookie collection + key-redaction
 *   - storage collection + key-redaction + per-value truncation
 *
 * Mirrors an earlier popup-smoke harness pattern,
 * but runs against PixelCheck's WhiteboxCollector class.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import {
  WhiteboxCollector,
  POPUP_CAP,
  NETWORK_REQUEST_CAP,
  STORAGE_VALUE_MAX_BYTES,
  WHITEBOX_RAW_VALUES_ENV,
} from "../../src/core/whitebox-collector.js";

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
}, 60_000);

afterAll(async () => {
  await browser?.close().catch(() => {});
});

async function newSession(): Promise<{
  context: BrowserContext;
  page: Page;
  collector: WhiteboxCollector;
}> {
  const context = await browser.newContext();

  // Answer example.org / .com / .net from here rather than from the internet.
  //
  // These tests navigate to those hosts fourteen times and none of them cares
  // what comes back — they assert on popup tracking, the network log, cookies
  // and storage. What they were quietly asserting as well was that the public
  // internet is reachable and fast: "captures a single popup opened via
  // window.open" waits a flat 1500 ms after the click, and failed once in CI
  // with `expected [] to have a length of 1` while passing 8/8 locally, which
  // is the signature of a timing dependency on somebody else's server rather
  // than a defect in the collector.
  //
  // The URLs are unchanged, so every assertion still means what it meant.
  await context.route(/https:\/\/example\.(org|com|net)/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<html><head><title>Example Domain</title></head><body><h1>Example Domain</h1></body></html>",
    }),
  );

  const page = await context.newPage();
  const collector = new WhiteboxCollector(context, page);
  collector.attach();
  return { context, page, collector };
}

describe("WhiteboxCollector — popups", () => {
  it("captures a single popup opened via window.open", async () => {
    const { context, page, collector } = await newSession();
    try {
      await page.setContent(
        `<button id="open" onclick="window.open('https://example.org','_blank')">open</button>`,
      );
      await page.click("#open");
      await new Promise((r) => setTimeout(r, 1500));

      const data = await collector.collect();
      expect(data.popups).toHaveLength(1);
      expect(data.popups[0].url).toContain("example.org");
      expect(data.popups[0].closed).toBe(false);
      expect(data.popups[0].title).toBeTypeOf("string");
    } finally {
      await context.close();
    }
  }, 30_000);

  it("preserves last_seen_url after popup closes", async () => {
    const { context, page, collector } = await newSession();
    try {
      await page.setContent(
        `<button id="open" onclick="window.open('https://example.org','_blank')">open</button>`,
      );
      await page.click("#open");
      await new Promise((r) => setTimeout(r, 1500));

      // First collect — populates the popupHistory cache.
      const first = await collector.collect();
      expect(first.popups[0].url).toContain("example.org");

      // Close the popup, then collect again.
      const popupPages = context.pages().filter((p) => p !== page);
      for (const p of popupPages) await p.close().catch(() => {});
      await new Promise((r) => setTimeout(r, 200));

      const second = await collector.collect();
      expect(second.popups[0].closed).toBe(true);
      expect(second.popups[0].url).toBe("");
      // last_seen_url survived the close
      expect(second.popups[0].last_seen_url).toContain("example.org");
    } finally {
      await context.close();
    }
  }, 30_000);

  it("enforces POPUP_CAP — never exceeds cap regardless of how many popups spawn", async () => {
    const { context, page, collector } = await newSession();
    try {
      // Spawn cap+5 popups synchronously from one user gesture (Chromium's
      // anti-spam may drop some, but our cap invariant must hold).
      const target = POPUP_CAP + 5;
      const opens = Array.from(
        { length: target },
        (_, i) => `window.open('https://example.${i % 3 === 0 ? "org" : i % 3 === 1 ? "com" : "net"}','_blank');`,
      ).join("\n");
      await page.setContent(`<button id="b" onclick="${opens}">b</button>`);
      await page.click("#b");
      await new Promise((r) => setTimeout(r, 2000));

      const data = await collector.collect();
      // Cap invariant: tracked popups never exceed cap.
      expect(data.popups.length).toBeLessThanOrEqual(POPUP_CAP);
    } finally {
      await context.close();
    }
  }, 60_000);
});

describe("WhiteboxCollector — network", () => {
  it("logs successful requests with status + duration + size", async () => {
    const { context, page, collector } = await newSession();
    try {
      // Use a small reliable target. example.com responses are stable.
      await page.goto("https://example.com");

      const data = await collector.collect();
      expect(data.network.request_count).toBeGreaterThan(0);
      expect(data.network.failure_count).toBe(0);
      const main = data.network.requests.find(
        (r) => r.url.includes("example.com") && r.method === "GET",
      );
      expect(main).toBeDefined();
      expect(main?.status).toBe(200);
      expect(main?.duration_ms).toBeGreaterThanOrEqual(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("logs failed requests with error_text", async () => {
    const { context, page, collector } = await newSession();
    try {
      // Trigger a request to a non-resolvable host. document.body must
      // exist before injecting the img — about:blank doesn't auto-create one.
      await page.goto("data:text/html,<html><body></body></html>");
      await page.evaluate(() => {
        const img = document.createElement("img");
        img.src = "https://this-host-definitely-does-not-exist-pixelcheck.invalid/x.png";
        document.body.appendChild(img);
      });
      await new Promise((r) => setTimeout(r, 2000));

      const data = await collector.collect();
      expect(data.network.failure_count).toBeGreaterThanOrEqual(1);
      const failure = data.network.failures.find((f) =>
        f.url.includes("does-not-exist-pixelcheck.invalid"),
      );
      expect(failure).toBeDefined();
      expect(failure?.error_text).toBeTypeOf("string");
      expect(failure?.error_text.length).toBeGreaterThan(0);
    } finally {
      await context.close();
    }
  }, 30_000);

  it("constants — NETWORK_REQUEST_CAP defined and sane", () => {
    expect(NETWORK_REQUEST_CAP).toBeGreaterThanOrEqual(100);
    expect(NETWORK_REQUEST_CAP).toBeLessThanOrEqual(10_000);
  });
});

describe("WhiteboxCollector — cookies", () => {
  const seeded = [
    { name: "user_id", value: "alice-12345", httpOnly: false, secure: false, sameSite: "Lax" as const },
    { name: "session", value: "secret-session-token-do-not-leak", httpOnly: true, secure: true, sameSite: "Strict" as const },
    { name: "api_key", value: "sk-test-VERY-PRIVATE", httpOnly: true, secure: true, sameSite: "Strict" as const },
    // A session cookie whose name gives nothing away.
    { name: "sid", value: "s%3Aopaque-session-id-77", httpOnly: true, secure: false, sameSite: "Lax" as const },
  ];

  async function seed(context: BrowserContext): Promise<void> {
    await context.addCookies(
      seeded.map((c) => ({ ...c, domain: "example.com", path: "/", expires: -1 })),
    );
  }

  it("reports every cookie's name, domain and flags but none of the values", async () => {
    const { context, page, collector } = await newSession();
    try {
      await seed(context);
      await page.goto("https://example.com/");

      const data = await collector.collect();
      expect(data.cookies).toHaveLength(seeded.length);
      for (const c of seeded) {
        const got = data.cookies.find((x) => x.name === c.name);
        expect(got, c.name).toBeDefined();
        expect(got!.value).toBe("[REDACTED]");
        expect(got!.domain).toBe("example.com");
        expect(got!.http_only).toBe(c.httpOnly);
        expect(got!.secure).toBe(c.secure);
        expect(got!.same_site).toBe(c.sameSite);
      }
      const json = JSON.stringify(data);
      for (const c of seeded) expect(json).not.toContain(c.value);
    } finally {
      await context.close();
    }
  }, 30_000);

  it(`returns values when ${WHITEBOX_RAW_VALUES_ENV}=1, still hiding sensitive names`, async () => {
    const prev = process.env[WHITEBOX_RAW_VALUES_ENV];
    process.env[WHITEBOX_RAW_VALUES_ENV] = "1";
    try {
      const { context, page, collector } = await newSession();
      try {
        await seed(context);
        await page.goto("https://example.com/");
        const data = await collector.collect();
        expect(data.cookies.find((c) => c.name === "user_id")?.value).toBe("alice-12345");
        expect(data.cookies.find((c) => c.name === "session")?.value).toBe("[REDACTED]");
        expect(data.cookies.find((c) => c.name === "api_key")?.value).toBe("[REDACTED]");
      } finally {
        await context.close();
      }
    } finally {
      if (prev === undefined) delete process.env[WHITEBOX_RAW_VALUES_ENV];
      else process.env[WHITEBOX_RAW_VALUES_ENV] = prev;
    }
  }, 30_000);
});

describe("WhiteboxCollector — storage", () => {
  it("reports each key with the length of its value instead of the value", async () => {
    const { context, page, collector } = await newSession();
    try {
      await page.goto("https://example.com/");
      await page.evaluate(() => {
        localStorage.setItem("display_name", "Alice");
        localStorage.setItem("auth_token", "Bearer-very-secret-jwt");
        sessionStorage.setItem("theme", "dark");
        sessionStorage.setItem("password", "p@ssw0rd!");
      });

      const data = await collector.collect();
      expect(data.storage.local_storage_keys).toBe(2);
      expect(data.storage.session_storage_keys).toBe(2);
      expect(data.storage.local_storage).toEqual({
        display_name: "[REDACTED:5]",
        auth_token: "[REDACTED:22]",
      });
      expect(data.storage.session_storage).toEqual({
        theme: "[REDACTED:4]",
        password: "[REDACTED:9]",
      });
    } finally {
      await context.close();
    }
  }, 30_000);

  it("gives the full length of a value past STORAGE_VALUE_MAX_BYTES", async () => {
    const { context, page, collector } = await newSession();
    try {
      await page.goto("https://example.com/");
      await page.evaluate((cap: number) => {
        localStorage.setItem("blob", "x".repeat(cap + 500));
      }, STORAGE_VALUE_MAX_BYTES);

      const data = await collector.collect();
      expect(data.storage.local_storage["blob"]).toBe(`[REDACTED:${STORAGE_VALUE_MAX_BYTES + 500}]`);
    } finally {
      await context.close();
    }
  }, 30_000);

  it(`with ${WHITEBOX_RAW_VALUES_ENV}=1, returns values, truncated past STORAGE_VALUE_MAX_BYTES`, async () => {
    const prev = process.env[WHITEBOX_RAW_VALUES_ENV];
    process.env[WHITEBOX_RAW_VALUES_ENV] = "1";
    try {
      const { context, page, collector } = await newSession();
      try {
        await page.goto("https://example.com/");
        await page.evaluate((cap: number) => {
          localStorage.setItem("display_name", "Alice");
          localStorage.setItem("auth_token", "Bearer-very-secret-jwt");
          localStorage.setItem("blob", "x".repeat(cap + 500));
        }, STORAGE_VALUE_MAX_BYTES);

        const data = await collector.collect();
        expect(data.storage.local_storage["display_name"]).toBe("Alice");
        expect(data.storage.local_storage["auth_token"]).toBe("[REDACTED]");
        const stored = data.storage.local_storage["blob"];
        expect(stored.length).toBeLessThanOrEqual(STORAGE_VALUE_MAX_BYTES + 100);
        expect(stored).toContain("[…truncated");
      } finally {
        await context.close();
      }
    } finally {
      if (prev === undefined) delete process.env[WHITEBOX_RAW_VALUES_ENV];
      else process.env[WHITEBOX_RAW_VALUES_ENV] = prev;
    }
  }, 30_000);
});

describe("WhiteboxCollector — addresses and popup text", () => {
  it("redacts credentials in the network log's URLs", async () => {
    const { context, page, collector } = await newSession();
    try {
      await page.goto("https://example.com/start?token=net-secret-start-1&lang=en");
      await page.evaluate(() =>
        fetch("https://example.com/api?access_token=net-secret-fetch-2&page=3").then((r) => r.text()),
      );

      const data = await collector.collect();
      const urls = data.network.requests.map((r) => r.url);
      expect(urls).toContain("https://example.com/start?token=[redacted]&lang=en");
      expect(urls).toContain("https://example.com/api?access_token=[redacted]&page=3");
      const json = JSON.stringify(data);
      expect(json).not.toContain("net-secret-start-1");
      expect(json).not.toContain("net-secret-fetch-2");
    } finally {
      await context.close();
    }
  }, 30_000);

  it("redacts credentials in a popup's address and body text", async () => {
    const { context, page, collector } = await newSession();
    // Built at runtime so no credential-shaped literal sits in the source.
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJwb3B1cCJ9", "cG9wdXAtc2lnbmF0dXJl"].join(".");
    try {
      await context.route(/https:\/\/example\.net\/welcome/, (route) =>
        route.fulfill({
          status: 200,
          contentType: "text/html",
          body: `<html><head><title>Welcome</title></head><body><p>Your key: ${jwt}</p><p>Continue at https://example.net/next?sig=popup-sig-4</p></body></html>`,
        }),
      );
      await page.setContent(
        `<button id="open" onclick="window.open('https://example.net/welcome?access_token=popup-secret-3','_blank')">open</button>`,
      );
      await page.click("#open");
      await expect.poll(() => context.pages().length, { timeout: 10_000 }).toBeGreaterThan(1);
      const popup = context.pages().find((p) => p !== page)!;
      await popup.waitForLoadState("load");

      const data = await collector.collect();
      expect(data.popups).toHaveLength(1);
      expect(data.popups[0].url).toBe("https://example.net/welcome?access_token=[redacted]");
      expect(data.popups[0].body_text).toContain("Your key: [redacted]");
      expect(data.popups[0].body_text).toContain("https://example.net/next?sig=[redacted]");
      const json = JSON.stringify(data);
      for (const secret of [jwt, "popup-secret-3", "popup-sig-4"]) expect(json).not.toContain(secret);
    } finally {
      await context.close();
    }
  }, 30_000);
});
