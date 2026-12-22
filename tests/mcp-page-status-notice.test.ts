/**
 * A page tool says when the page answered with an HTTP error status.
 *
 * A URL that answers 404 or 500 still opens, so the reply said
 * `status: "ok"` and described the site's error page with nothing to say
 * it was one. The reply now ends with a line naming the status. The result
 * itself is unchanged: the line is a separate text block, like the notice
 * for an unknown persona.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

import { pageErrorStatus, pageStatusNotice } from "../src/mcp/page-status-notice.js";
import { redactUrl } from "../src/core/url-redaction.js";

const state = vi.hoisted(() => ({ reply: {} as Record<string, unknown> }));

// The page tools' primitives, replaced so no browser or model runs.
vi.mock("../src/core/primitives/see.js", () => ({ see: vi.fn(async () => state.reply) }));
vi.mock("../src/core/primitives/act.js", () => ({ act: vi.fn(async () => state.reply) }));
vi.mock("../src/core/primitives/extract.js", () => ({ extract: vi.fn(async () => state.reply) }));
vi.mock("../src/core/primitives/diagnose.js", () => ({ diagnose: vi.fn(async () => state.reply) }));

import { seeTool } from "../src/mcp/tools/see.js";
import { actTool } from "../src/mcp/tools/act.js";
import { extractTool } from "../src/mcp/tools/extract.js";
import { diagnoseTool } from "../src/mcp/tools/diagnose.js";

const URL_FINAL = "https://example.com/missing";

function doc(url: string, status: number | null, resource_type = "document") {
  return { url, method: "GET", resource_type, status, duration_ms: 1, size_bytes: 1 };
}

function reply(requests: ReturnType<typeof doc>[], over: Record<string, unknown> = {}) {
  return {
    status: "ok",
    url_final: URL_FINAL,
    diagnostics: { collected_at: "always", network: { requests, failures: [] } },
    ...over,
  };
}

const NOT_FOUND =
  "The page answered HTTP 404 (Not Found). " +
  "The reply describes the page the site sent with that status, not a page that loaded normally.";

describe("pageErrorStatus", () => {
  it("is the final page's status when it is 400 or above", () => {
    expect(pageErrorStatus(reply([doc(URL_FINAL, 404)]))).toBe(404);
    expect(pageErrorStatus(reply([doc(URL_FINAL, 503)]))).toBe(503);
  });

  it("is nothing for a page that answered normally", () => {
    expect(pageErrorStatus(reply([doc(URL_FINAL, 200)]))).toBeUndefined();
    expect(pageErrorStatus(reply([doc(URL_FINAL, 304)]))).toBeUndefined();
  });

  it("leaves out a redirect hop at the final URL, after a redirect back to it", () => {
    expect(pageErrorStatus(reply([doc(URL_FINAL, 302), doc(URL_FINAL, 410)]))).toBe(410);
    expect(pageErrorStatus(reply([doc(URL_FINAL, 307), doc(URL_FINAL, 200)]))).toBeUndefined();
  });

  it("says nothing when the answers for the final URL disagree, as with a frame at the same URL", () => {
    expect(pageErrorStatus(reply([doc(URL_FINAL, 404), doc(URL_FINAL, 200)]))).toBeUndefined();
    expect(pageErrorStatus(reply([doc(URL_FINAL, 200), doc(URL_FINAL, 404)]))).toBeUndefined();
    expect(pageErrorStatus(reply([doc(URL_FINAL, 404), doc(URL_FINAL, 404)]))).toBe(404);
  });

  it("says nothing when an answer for the final URL has no status yet", () => {
    expect(pageErrorStatus(reply([doc(URL_FINAL, null), doc(URL_FINAL, 404)]))).toBeUndefined();
    expect(pageErrorStatus(reply([doc(URL_FINAL, 404), doc(URL_FINAL, null)]))).toBeUndefined();
  });

  it("says nothing when a document request for the final URL failed, since a failure keeps no status", () => {
    const failed = reply([doc(URL_FINAL, 404)]);
    failed.diagnostics.network.failures = [
      { url: URL_FINAL, method: "GET", resource_type: "document", error_text: "net::ERR_ABORTED" },
    ] as never[];
    expect(pageErrorStatus(failed)).toBeUndefined();
    // A failed request for something else does not matter.
    const other = reply([doc(URL_FINAL, 404)]);
    other.diagnostics.network.failures = [
      { url: "https://cdn.example/app.js", method: "GET", resource_type: "script", error_text: "net::ERR_FAILED" },
    ] as never[];
    expect(pageErrorStatus(other)).toBe(404);
  });

  it("ignores other documents, such as a frame, and requests that are not documents", () => {
    expect(pageErrorStatus(reply([doc(URL_FINAL, 200), doc("https://ads.example/frame", 404)]))).toBeUndefined();
    expect(pageErrorStatus(reply([doc(URL_FINAL, 200), doc(URL_FINAL, 404, "fetch")]))).toBeUndefined();
  });

  it("matches the final URL with a fragment, and with a query the network log redacted", () => {
    expect(pageErrorStatus(reply([doc(URL_FINAL, 404)], { url_final: `${URL_FINAL}#top` }))).toBe(404);
    const withToken = "https://example.com/missing?access_token=abcdef0123456789abcdef";
    const logged = redactUrl(withToken);
    expect(logged).not.toBe(withToken);
    // The log holds the redacted URL; url_final may hold it either way.
    expect(pageErrorStatus(reply([doc(logged, 404)], { url_final: withToken }))).toBe(404);
    expect(pageErrorStatus(reply([doc(logged, 404)], { url_final: logged }))).toBe(404);
  });

  it("is nothing when the call failed or there is no network log", () => {
    expect(pageErrorStatus(reply([doc(URL_FINAL, 404)], { status: "error" }))).toBeUndefined();
    expect(pageErrorStatus({ status: "ok", url_final: URL_FINAL })).toBeUndefined();
    expect(pageErrorStatus(reply([doc(URL_FINAL, null)]))).toBeUndefined();
  });

  it("is nothing when the log was cut at its request limit", () => {
    // The kept requests are the first ones: a later answer for the same URL
    // may be among those left out, so the 404 kept here may be stale.
    const cut = reply([doc(URL_FINAL, 404)]);
    (cut.diagnostics.network as Record<string, unknown>).truncated_count = 3;
    expect(pageErrorStatus(cut)).toBeUndefined();
    expect(pageStatusNotice(cut)).toBeNull();
  });
});

describe("pageStatusNotice", () => {
  it("names the status and its text", () => {
    expect(pageStatusNotice(reply([doc(URL_FINAL, 404)]))).toBe(NOT_FOUND);
  });

  it("names a status Node has no text for by number only", () => {
    expect(pageStatusNotice(reply([doc(URL_FINAL, 599)]))).toMatch(/^The page answered HTTP 599\. /);
  });

  it("is null when there is nothing to say", () => {
    expect(pageStatusNotice(reply([doc(URL_FINAL, 200)]))).toBeNull();
  });
});

describe("the page tools end their reply with it", () => {
  beforeEach(() => {
    state.reply = reply([doc(URL_FINAL, 404)]);
  });

  it.each([
    ["see", seeTool.handler, { url: URL_FINAL }],
    ["act", actTool.handler, { url: URL_FINAL, steps: [{ type: "wait", ms: 1 }] }],
    ["extract", extractTool.handler, { url: URL_FINAL, instruction: "the heading" }],
    ["diagnose", diagnoseTool.handler, { url: URL_FINAL }],
  ])("%s", async (_name, handler, args) => {
    const res = await handler(args);
    expect(res.content).toHaveLength(2);
    expect(res.content[1]).toEqual({ type: "text", text: NOT_FOUND });
    // The result block is the result as before: no field was added.
    expect(JSON.parse(res.content[0]!.text as string)).not.toHaveProperty("http_status");

    state.reply = reply([doc(URL_FINAL, 200)]);
    expect((await handler(args)).content).toHaveLength(1);
  });
});
