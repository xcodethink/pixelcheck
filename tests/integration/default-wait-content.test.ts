/**
 * The default wait and content that is still on its way, with real Chromium.
 *
 * The settle step used to end once the DOM had been quiet for 300 ms. A page
 * that renders its content a second after load, or once a request comes
 * back, was captured as an empty shell, and the result did not say it might
 * still be loading. A visible "Loading…" with no other loading signal was
 * not flagged either.
 *
 * Within the same 3 s budget the step now also waits for the page's
 * unfinished fetch and XHR requests, for an empty app mount point to get
 * content, and for text that only says "Loading…" to go. Whatever is still
 * there when the budget runs out flags `may_still_be_loading: true`.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { see } from "../../src/core/primitives/see.js";
import { startFixtureServer, type FixtureServer } from "../fixtures/test-site/server.js";

let fixture: FixtureServer;
let workspace: string;

beforeAll(async () => {
  fixture = await startFixtureServer();
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "default-wait-content-"));
}, 60_000);

afterAll(async () => {
  await fixture?.close().catch(() => {});
  fs.rmSync(workspace, { recursive: true, force: true });
});

const open = (file: string) =>
  see({ url: `${fixture.url}/wait/${file}`, artifactsRoot: workspace, timeoutMs: 10_000 });

describe("see waits for content that is still on its way", () => {
  it("captures an app that renders into an empty mount point a second after load", async () => {
    const r = await open("empty-mount.html");
    expect(r.status).toBe("ok");
    expect(r.dom?.text_excerpt).toContain("Three orders are waiting to ship.");
    expect(r.dom?.interactive_count).toBe(1);
    expect("may_still_be_loading" in r).toBe(false);
  }, 30_000);

  it("captures content that arrives with a request finishing 2 s after load", async () => {
    const r = await open("fetch-then-render.html");
    expect(r.status).toBe("ok");
    expect(r.dom?.text_excerpt).toContain("Your balance is 42 credits.");
    expect("may_still_be_loading" in r).toBe(false);
  }, 30_000);

  it("flags a page whose requests are still running when the budget ends", async () => {
    const r = await open("fetch-too-slow.html");
    expect(r.status).toBe("ok");
    expect(r.may_still_be_loading).toBe(true);
    expect(r.duration_ms).toBeLessThan(8_000);
  }, 30_000);

  it("flags a page that only says Loading…", async () => {
    const r = await open("loading-text-stays.html");
    expect(r.status).toBe("ok");
    expect(r.may_still_be_loading).toBe(true);
  }, 30_000);

  it("flags a loading message that shares its element with an icon", async () => {
    const r = await open("loading-beside-icon.html");
    expect(r.status).toBe("ok");
    expect(r.may_still_be_loading).toBe(true);
  }, 30_000);

  it("does not wait for a mount point that is empty but not shown", async () => {
    const r = await open("hidden-empty-mount.html");
    expect(r.status).toBe("ok");
    expect(r.dom?.text_excerpt).toContain("Everything on this page is already here.");
    expect("may_still_be_loading" in r).toBe(false);
  }, 30_000);

  it("still does not flag a complete page that keeps polling", async () => {
    const r = await open("busy.html");
    expect(r.status).toBe("ok");
    expect("may_still_be_loading" in r).toBe(false);
    expect(r.duration_ms).toBeLessThan(7_000);
  }, 30_000);
});

describe("a loading message that says what is loading, and a single placeholder block", () => {
  it("waits for the content behind the message", async () => {
    // Without the full-page scroll, which takes a second of its own.
    const r = await see({ url: `${fixture.url}/wait/loading-data.html`, artifactsRoot: workspace, timeoutMs: 10_000, fullPage: false });
    expect(r.dom?.text_excerpt).toContain("Active users: 1,284");
    expect("may_still_be_loading" in r).toBe(false);
  }, 30_000);

  it.each(["loading-messages-stay.html", "one-skeleton-stays.html"])("flags %s, within the budget", async (file) => {
    const r = await open(file);
    expect(r.status).toBe("ok");
    expect(r.may_still_be_loading).toBe(true);
    expect(r.duration_ms).toBeLessThan(7_000);
  }, 30_000);

  it("does not flag a finished page with words and classes that only look like them", async () => {
    // "Loading docks", a long sentence that ends in dots, a `skeleton` class
    // on the whole page, a sheen in a link, a `skeleton-key` box, a progress
    // bar with a value.
    const r = await open("finished-lookalikes.html");
    expect(r.dom?.text_excerpt).toContain("Open every day.");
    expect("may_still_be_loading" in r).toBe(false);
  }, 30_000);
});
