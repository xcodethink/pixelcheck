/**
 * The DOM summary loaded the way `npm run audit` and the other tsx entry
 * points load it.
 *
 * tsx compiles with esbuild's keepNames, which wraps a function assigned to a
 * name in `__name(...)`. The summary's collection runs inside `page.evaluate`,
 * in the page, where `__name` does not exist: one such helper in it makes the
 * whole collection throw, and the summary reads "(unable to read page)". The
 * published build (tsc) and this test runner add no wrapper, so the other
 * summary tests cannot see it; only a module loaded through tsx does.
 */

import { it, expect, beforeAll, afterAll } from "vitest";
import { chromium, type Browser } from "playwright";
import { tsImport } from "tsx/esm/api";

type DomSummaryModule = typeof import("../../src/agent/dom-summary.js");

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
});

it("reads the page when loaded through tsx", async () => {
  const mod = (await tsImport("../../src/agent/dom-summary.ts", import.meta.url)) as DomSummaryModule;
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <h1>Plans</h1>
      <p>Pick the plan that fits your team.</p>
      <button aria-pressed="true">Monthly</button>
      <input name="seats" value="12">
      <iframe srcdoc="<p>Terms</p>" style="width:300px;height:120px"></iframe>
      <x-open>Yearly</x-open><x-closed></x-closed>
      <script>
        document.querySelector("x-open").attachShadow({ mode: "open" }).innerHTML = "<button><slot></slot></button>";
        document.querySelector("x-closed").attachShadow({ mode: "closed" }).innerHTML = "<p>closed</p>";
      </script>
    `);
    const summary = mod.formatDomSummary(await mod.extractDomSummary(page));
    expect(summary).not.toContain("(unable to read page)");
    expect(summary).toContain("Plans");
    expect(summary).toContain("Pick the plan that fits your team.");
    expect(summary).toContain("Monthly");
    expect(summary).toContain("[Frame]\nTerms");
    expect(summary).toContain('<button> "Yearly"');
    expect(summary).toContain("[Not Read]");
  } finally {
    await page.close();
  }
});
