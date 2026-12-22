/**
 * Console errors are kept within limits as they arrive.
 *
 * A page in an error loop logs thousands of errors a second. Every one was
 * kept and returned: one `see` replied with about 5 MB, a 15-second `act`
 * with about 90 MB, and the server's memory grew past a gigabyte. The
 * primitives (`recordConsoleErrors`) and the audit recorder now keep the
 * first distinct errors, cut long ones, and count the rest.
 */

import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Page } from "playwright";
import { recordConsoleErrors } from "../src/core/browser/open-page.js";
import { Recorder } from "../src/core/recorder.js";
import {
  CONSOLE_ERRORS_KEPT,
  CONSOLE_ERROR_MAX_CHARS,
  consoleErrorCount,
} from "../src/core/console-errors.js";

type Handler = (arg: unknown) => void;

function fakePage(): { page: Page; fire: (event: string, arg: unknown) => void } {
  const handlers = new Map<string, Handler[]>();
  const page = {
    on(event: string, cb: Handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), cb]);
      return page;
    },
  } as unknown as Page;
  return { page, fire: (event, arg) => (handlers.get(event) ?? []).forEach((cb) => cb(arg)) };
}

function consoleMessage(text: string, url = "https://app.example/app.js") {
  return { type: () => "error", text: () => text, location: () => ({ url }) };
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("recordConsoleErrors (see, act, extract)", () => {
  it("keeps the first distinct errors and counts every one", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    for (let i = 0; i < 10_000; i++) fire("console", consoleMessage(`render failed #${i % 200}`));
    expect(list.length).toBe(CONSOLE_ERRORS_KEPT);
    expect(consoleErrorCount(list)).toBe(10_000);
    expect(list[0]!.text).toBe("render failed #0");
    expect(new Set(list.map((e) => e.text)).size).toBe(list.length);
  });

  it("keeps one entry for an error repeated in a loop", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    for (let i = 0; i < 5_000; i++) fire("console", consoleMessage("Maximum update depth exceeded"));
    fire("pageerror", new Error("a different failure"));
    expect(list.map((e) => e.text)).toEqual(["Maximum update depth exceeded", "a different failure"]);
    expect(consoleErrorCount(list)).toBe(5_001);
  });

  it("cuts a long text and stack, and marks the cut", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const err = new Error("x".repeat(50_000));
    err.stack = `Error: boom\n${"    at frame (https://app.example/app.js:1:1)\n".repeat(5_000)}`;
    fire("pageerror", err);
    expect(list[0]!.text.length).toBe(CONSOLE_ERROR_MAX_CHARS + 1);
    expect(list[0]!.text.endsWith("…")).toBe(true);
    expect(list[0]!.location!.length).toBe(CONSOLE_ERROR_MAX_CHARS + 1);
  });

  it("still removes credentials from what it keeps", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    fire("requestfailed", {
      url: () => "https://api.example/v1?access_token=secret-value-123",
      failure: () => ({ errorText: "net::ERR_FAILED" }),
    });
    expect(list[0]!.text).not.toContain("secret-value-123");
  });

  it("keeps a reply for a flooding page small", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    for (let i = 0; i < 20_000; i++) fire("console", consoleMessage(`${"e".repeat(300)} ${i}`));
    expect(JSON.stringify(list).length).toBeLessThan(150_000);
    expect(consoleErrorCount(list)).toBe(20_000);
  });
});

describe("Recorder (audits)", () => {
  it("keeps the first distinct errors of a step and starts again after a drain", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recorder-bounded-"));
    dirs.push(dir);
    const { page, fire } = fakePage();
    const r = new Recorder(page, dir);
    for (let i = 0; i < 10_000; i++) fire("console", consoleMessage(`step one #${i}`));
    const first = r.drainConsoleErrors();
    expect(first.length).toBe(CONSOLE_ERRORS_KEPT);
    expect(first[0]!.text).toBe("step one #0");
    fire("console", consoleMessage("step two"));
    expect(r.drainConsoleErrors().map((e) => e.text)).toEqual(["step two"]);
  });
});
