/**
 * Credentials must not reach tool output through the diagnostics: the
 * proxy setting `doctor` reports (the MCP doctor tool returns it to the
 * model), and the console errors, uncaught page errors and failed requests
 * the browser primitives and the audit recorder capture (a script URL, a
 * stack trace or a failed request's URL can carry a token).
 *
 * The secret values below are written out as literals, not imported, so a
 * change to the redaction constants cannot make these tests pass vacuously.
 */

import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "./helpers/agent-component-loaded.js";
import { runDoctor, shownProxySetting } from "../src/commands/doctor.js";
import { recordConsoleErrors } from "../src/core/browser/open-page.js";
import { redactConsoleError } from "../src/core/console-redaction.js";
import { Recorder } from "../src/core/recorder.js";

const PROXY_PASSWORD = "s3cretPr0xyPass";
const PAGE_TOKEN = "tok_9f8e7d6c5b4a39281706";
const AMZ_SIGNATURE = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

describe("shownProxySetting", () => {
  it("hides the login of a proxy URL and says so", () => {
    const shown = shownProxySetting(`http://alice:${PROXY_PASSWORD}@proxy.corp:8080`);
    expect(shown).not.toContain(PROXY_PASSWORD);
    expect(shown).not.toContain("alice");
    expect(shown).toBe("http://proxy.corp:8080 (login hidden)");
  });

  it("hides the login when the setting has no scheme", () => {
    const shown = shownProxySetting(`alice:${PROXY_PASSWORD}@proxy.corp:3128`);
    expect(shown).not.toContain(PROXY_PASSWORD);
    expect(shown).toBe("proxy.corp:3128 (login hidden)");
  });

  it("hides a password that holds an unencoded @, / or ?", () => {
    for (const pass of ["p@ss/word?x", "p/ss@word", "pa?ss#word"]) {
      const shown = shownProxySetting(`http://alice:${pass}@proxy.corp:8080`);
      expect(shown).not.toContain("word");
      expect(shown).toContain("proxy.corp:8080");
      expect(shown).toContain("(login hidden)");
    }
  });

  it("leaves a proxy setting without a login as written", () => {
    expect(shownProxySetting("http://proxy.corp:8080")).toBe("http://proxy.corp:8080");
    expect(shownProxySetting("proxy.corp:3128")).toBe("proxy.corp:3128");
  });
});

describe("doctor's Network proxy check", () => {
  let tmpRoot: string;
  const saved: Record<string, string | undefined> = {};
  const KEYS = ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS", "PIXELCHECK_HOME"];

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "diag-redaction-"));
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env.PIXELCHECK_HOME = path.join(tmpRoot, "home");
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("does not print the proxy password", async () => {
    process.env.HTTPS_PROXY = `http://alice:${PROXY_PASSWORD}@proxy.corp:8080`;
    const report = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    const check = report.checks.find((c) => c.name === "Network proxy");
    expect(check?.status).toBe("ok");
    expect(check?.message).toContain("HTTPS_PROXY=http://proxy.corp:8080 (login hidden)");
    expect(JSON.stringify(report)).not.toContain(PROXY_PASSWORD);
  });

  it("does not print the password from the lower-case variable either", async () => {
    process.env.https_proxy = `alice:${PROXY_PASSWORD}@proxy.corp:3128`;
    const report = await runDoctor({ projectDir: tmpRoot, skipNetwork: true });
    expect(JSON.stringify(report)).not.toContain(PROXY_PASSWORD);
  });
});

/** A page stand-in that lets a test fire the events the listeners watch. */
function fakePage(): Page & { fire(event: string, arg: unknown): void } {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    fire(event: string, arg: unknown) {
      emitter.emit(event, arg);
    },
  }) as unknown as Page & { fire(event: string, arg: unknown): void };
}

/** Fire one of each captured kind, each carrying a credential. */
function fireLeakyEvents(page: { fire(event: string, arg: unknown): void }): void {
  page.fire("console", {
    type: () => "error",
    text: () => `Failed to load https://api.example.test/me?access_token=${PAGE_TOKEN}`,
    location: () => ({ url: `https://cdn.example.test/app.js?token=${PAGE_TOKEN}` }),
  });
  const err = new Error(`Request to https://api.example.test/data?token=${PAGE_TOKEN} failed`);
  err.stack = `Error: boom\n    at load (https://cdn.example.test/app.js?token=${PAGE_TOKEN}:1:20)`;
  page.fire("pageerror", err);
  page.fire("requestfailed", {
    failure: () => ({ errorText: "net::ERR_FAILED" }),
    url: () =>
      `https://bucket.example.test/file.pdf?X-Amz-Credential=AKIAEXAMPLE&X-Amz-Signature=${AMZ_SIGNATURE}`,
  });
}

function expectNoCredentials(entries: unknown): void {
  const json = JSON.stringify(entries);
  expect(json).not.toContain(PAGE_TOKEN);
  expect(json).not.toContain(AMZ_SIGNATURE);
  expect(json).toContain("[redacted]");
}

describe("console errors captured by the browser primitives", () => {
  it("are stored with credentials removed from text and location", () => {
    const page = fakePage();
    const errors = recordConsoleErrors(page);
    fireLeakyEvents(page);
    expect(errors.map((e) => e.type)).toEqual(["console", "pageerror", "requestfailed"]);
    expectNoCredentials(errors);
    // What is not a credential stays readable.
    expect(errors[0]?.location).toContain("https://cdn.example.test/app.js");
    expect(errors[2]?.text).toContain("net::ERR_FAILED https://bucket.example.test/file.pdf");
  });

  it("ignore console messages that are not errors", () => {
    const page = fakePage();
    const errors = recordConsoleErrors(page);
    page.fire("console", {
      type: () => "log",
      text: () => `token=${PAGE_TOKEN}`,
      location: () => ({ url: "" }),
    });
    expect(errors).toEqual([]);
  });
});

describe("console errors captured by the audit recorder", () => {
  let tmpRoot: string;
  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "diag-recorder-"));
  });
  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("are stored with credentials removed from text and location", () => {
    const page = fakePage();
    const recorder = new Recorder(page, path.join(tmpRoot, "artefacts"));
    fireLeakyEvents(page);
    const errors = recorder.getConsoleErrors();
    expect(errors.map((e) => e.type)).toEqual(["console", "pageerror", "requestfailed"]);
    expectNoCredentials(errors);
    expectNoCredentials(recorder.drainConsoleErrors());
  });
});

describe("redactConsoleError", () => {
  it("keeps an entry without a location free of a location key", () => {
    const entry = redactConsoleError({ type: "requestfailed" as const, text: "net::ERR_FAILED", timestamp: "t" });
    expect(entry).toEqual({ type: "requestfailed", text: "net::ERR_FAILED", timestamp: "t" });
    expect("location" in entry).toBe(false);
  });

  it("leaves text without credentials exactly as written", () => {
    const text = "Uncaught TypeError: x is undefined (see https://example.test/docs.)";
    expect(redactConsoleError({ text, location: "https://example.test/app.js:3:7" })).toEqual({
      text,
      location: "https://example.test/app.js:3:7",
    });
  });
});
