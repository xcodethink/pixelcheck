/**
 * Which field names hide a field's value.
 *
 * One list decides it for the three places that read field values: the
 * page summary, the masking of screenshots, and the value an `act` fill
 * reads back. A field named `author`, `passenger`, `discard` or `compass`
 * used to match it, because those words contain "auth", "pass" and "card",
 * so the value of an ordinary field came back as `[redacted]`.
 *
 * All three read the page inside the browser, so only a real browser can
 * show whether they agree.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";

import { extractDomSummary } from "../../src/agent/dom-summary.js";
import { redactSensitiveInputs } from "../../src/core/recorder.js";
import { act } from "../../src/core/primitives/act.js";

const ORDINARY = [
  "author",
  "authors",
  "article_author",
  "articleAuthor",
  "author-name",
  "Author",
  "passenger",
  "passengers",
  "passenger_name",
  "passengerName",
  "discard",
  "compass",
];

const SENSITIVE = [
  "authorization",
  "auth_token",
  "authToken",
  "auth",
  "author_token",
  "authorToken",
  "authorized",
  "passport",
  "passport_author",
  "password",
  "passengerPassport",
  "discard_card",
  "card_number",
  "compass_secret",
  "encompass",
  "userPin",
  "PassWord",
];

const html = `<!doctype html><body>${[...ORDINARY, ...SENSITIVE]
  .map((name, i) => `<input id="f${i}" name="${name}" value="value-${i}" maxlength="8">`)
  .join("")}</body>`;

let browser: Browser;
let server: http.Server;
let base: string;
let workspace: string;

beforeAll(async () => {
  browser = await chromium.launch();
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "field-names-"));
  server = http.createServer((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("names that hide a field's value", () => {
  it("are the same in the page summary and in a masked screenshot", async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(html);
      const summary = (await extractDomSummary(page, 100, 5000)).elements;
      const pass = await redactSensitiveInputs(page);
      const masked: Record<string, boolean> = await page.evaluate(() =>
        Object.fromEntries(
          Array.from(document.querySelectorAll("input")).map((el) => [el.name, el.value === "********"]),
        ),
      );
      await pass.restore();

      const inSummary = Object.fromEntries(
        [...ORDINARY, ...SENSITIVE].map((name, i) => [name, !summary.includes(`value="value-${i}"`)]),
      );
      const wanted = Object.fromEntries([
        ...ORDINARY.map((n) => [n, false]),
        ...SENSITIVE.map((n) => [n, true]),
      ]);
      expect(inSummary).toEqual(wanted);
      expect(masked).toEqual(wanted);
    } finally {
      await page.close();
    }
  });

  it("are the same in the value a fill reads back", async () => {
    const names = [...ORDINARY, ...SENSITIVE];
    // Every field keeps 8 characters, so each fill is reported.
    const r = await act({
      url: base,
      steps: names.map((_n, i) => ({ type: "fill" as const, selector: `#f${i}`, value: `typed-${i}-long` })),
      artifactsRoot: workspace,
      waitFor: "domcontentloaded",
    });
    const hidden = Object.fromEntries(
      names.map((name, i) => [name, (r.steps[i]!.output as { value?: string }).value === "[redacted]"]),
    );
    expect(hidden).toEqual(
      Object.fromEntries([...ORDINARY.map((n) => [n, false]), ...SENSITIVE.map((n) => [n, true])]),
    );
  }, 60_000);
});
