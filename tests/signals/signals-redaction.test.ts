/**
 * The agent loop's error and network signals go into step results, which are
 * written to `audit.json`. A script URL, a stack frame, a failed resource's
 * URL or a request URL can carry a token, so what the collectors hand out has
 * credentials removed. Matching is unchanged: ignore patterns and a network
 * criterion's `url_pattern` still see the URL as the page requested it.
 *
 * The secret values are written out as literals, not imported, so a change
 * to the redaction constants cannot make these tests pass vacuously.
 */

import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it } from "vitest";
import { ErrorSignalCollector } from "../../src/agent/signals/errors.js";
import { NetworkSignalCollector } from "../../src/agent/signals/network.js";

const TOKEN = "tok_5e4d3c2b1a09f8e7d6c5";
const SIGNATURE = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
const PROXY_PASS = "hunter2Passw0rd";

class FakePage extends EventEmitter {}

function request(url: string, resourceType = "script", failure: string | null = null) {
  return {
    url: () => url,
    method: () => "GET",
    resourceType: () => resourceType,
    failure: () => (failure ? { errorText: failure } : null),
  };
}

function expectClean(value: unknown): void {
  const json = JSON.stringify(value);
  expect(json).not.toContain(TOKEN);
  expect(json).not.toContain(SIGNATURE);
  expect(json).not.toContain(PROXY_PASS);
  expect(json).toContain("[redacted]");
}

describe("ErrorSignalCollector records", () => {
  let page: FakePage;
  let collector: ErrorSignalCollector;

  beforeEach(() => {
    page = new FakePage();
    collector = new ErrorSignalCollector(page as any);
    collector.start();
  });

  it("have credentials removed from message, location and URL, for every kind", () => {
    page.emit("console", {
      type: () => "error",
      text: () => `GET https://api.example.test/me?access_token=${TOKEN} 401`,
      location: () => ({ url: `https://cdn.example.test/app.js?token=${TOKEN}`, lineNumber: 7 }),
    });
    const err = new Error(`fetch https://api.example.test/data?token=${TOKEN} failed`);
    err.stack = `Error: boom\n    at load (https://cdn.example.test/app.js?token=${TOKEN}:1:20)`;
    page.emit("pageerror", err);
    page.emit(
      "requestfailed",
      request(`https://user:${PROXY_PASS}@files.example.test/a.pdf?X-Amz-Signature=${SIGNATURE}`, "document", "net::ERR_FAILED"),
    );
    page.emit("response", {
      status: () => 403,
      url: () => `https://cdn.example.test/style.css?sig=${SIGNATURE}`,
      request: () => request(`https://cdn.example.test/style.css?sig=${SIGNATURE}`, "stylesheet"),
    });

    const snap = collector.snapshot();
    expect(snap.records.map((r) => r.type)).toEqual(["console", "pageerror", "requestfailed", "resource_4xx_5xx"]);
    expectClean(snap.records);
    // What is not a credential stays readable, and the counts are unchanged.
    expect(snap.records[2]?.url).toBe("https://files.example.test/a.pdf?X-Amz-Signature=[redacted]");
    expect(snap.records[3]?.message).toContain("403 on stylesheet https://cdn.example.test/style.css");
    expect(snap.console_errors).toBe(1);
    expect(snap.pageerrors).toBe(1);
    expect(snap.request_failures).toBe(2);
  });

  it("are still filtered by ignore patterns written against the raw text", () => {
    collector.setIgnorePatterns([`token=${TOKEN}`]);
    page.emit("console", {
      type: () => "error",
      text: () => `noise from https://widget.example.test/x.js?token=${TOKEN}`,
      location: () => ({ url: "https://widget.example.test/x.js", lineNumber: 1 }),
    });
    expect(collector.snapshot().total).toBe(0);
  });
});

describe("NetworkSignalCollector snapshot", () => {
  let page: FakePage;
  let collector: NetworkSignalCollector;

  beforeEach(() => {
    page = new FakePage();
    collector = new NetworkSignalCollector(page as any);
    collector.start();
  });

  it("has credentials removed from every listed URL", () => {
    const ok = request(`https://api.example.test/feed?access_token=${TOKEN}`, "fetch");
    const denied = request(`https://files.example.test/a.pdf?X-Amz-Signature=${SIGNATURE}`, "document");
    const failed = request(`https://user:${PROXY_PASS}@proxy-target.example.test/`, "fetch", "net::ERR_FAILED");
    for (const r of [ok, denied, failed]) page.emit("request", r);
    page.emit("response", { status: () => 200, request: () => ok });
    page.emit("response", { status: () => 403, request: () => denied });
    page.emit("requestfailed", failed);

    const snap = collector.snapshot();
    expect(snap.total_requests).toBe(3);
    expect(snap.failed_requests).toBe(2);
    expectClean(snap);
    expect(snap.all[0]?.url).toBe("https://api.example.test/feed?access_token=[redacted]");
    expect(snap.all[2]?.url).toBe("https://proxy-target.example.test/");
  });

  it("leaves a URL without credentials exactly as requested", () => {
    const plain = request("https://api.example.test/ping?page=2&sort=asc", "fetch");
    page.emit("request", plain);
    page.emit("response", { status: () => 200, request: () => plain });
    expect(collector.snapshot().all[0]?.url).toBe("https://api.example.test/ping?page=2&sort=asc");
  });

  it("still matches a criterion's url_pattern against the URL as requested", () => {
    const r = request(`https://api.example.test/feed?access_token=${TOKEN}`, "fetch");
    page.emit("request", r);
    page.emit("response", { status: () => 200, request: () => r });
    expect(collector.findMatching({ url_pattern: `access_token=${TOKEN}` })).toHaveLength(1);
    expect(collector.findMatching({ url_pattern: "re:access_token=tok_" })).toHaveLength(1);
  });
});
