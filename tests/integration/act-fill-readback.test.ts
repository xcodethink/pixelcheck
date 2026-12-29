/**
 * What an `act` step says when the page did not take the action the way it
 * was asked: a `fill` whose value the field changed or refused, and a
 * `click` or `fill` whose selector matched more than one element.
 *
 * Before this was fixed, all of these reported a bare `status: "ok"`: a
 * field with `maxlength="5"` given ten characters, a field that rewrites
 * what is typed, a field that puts its old value back, and a selector that
 * matched two fields of which only the first was filled. Nothing in the
 * reply showed that the page held something else.
 *
 * The step still reports `ok` — a field that formats a phone number is a
 * page working as designed — and its `output` says what the field holds.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";

import { act, type ActResult, type ActStep } from "../../src/core/primitives/act.js";

const PAGE = `<!doctype html>
<html><head><title>fill</title></head><body>
  <input id="plain">
  <input id="max5" maxlength="5">
  <input id="controlled" value="LOCKED" oninput="this.value='LOCKED'">
  <input id="upper" oninput="this.value=this.value.toUpperCase().slice(0,3)">
  <input id="phone" oninput="this.value=this.value.replace(/(\\d{3})(\\d{3})(\\d{4})/,'($1) $2-$3')">
  <input class="dupin"><input class="dupin">
  <button class="multi" type="button">one</button>
  <button class="multi" type="button">two</button>
  <button class="multi" type="button">three</button>
  <button id="single" type="button">single</button>
  <input type="password" id="pw" maxlength="4">
  <input id="card_number" maxlength="4">
  <textarea id="ta"></textarea>
  <div id="ce" contenteditable="true"></div>
  <input id="long" maxlength="150">
  <input id="nav" oninput="if (this.value.length >= 3) location.href = '/other'">
  <input id="push" maxlength="4" oninput="history.pushState(null, '', '/pushed')">
  <input id="hash" maxlength="4" oninput="location.hash = 'n' + this.value.length">
  <button class="adder" type="button"
    onclick="this.insertAdjacentHTML('afterend', '<button class=&quot;adder&quot; type=&quot;button&quot;>more</button>')">add</button>
  <input id="nocontent" maxlength="4" oninput="location.href = '/nocontent'">
  <input id="rewrite" oninput="document.open(); document.write('<input id=&quot;rewrite&quot; value=&quot;REPLACED&quot;>'); document.close();">
  <input id="swap" oninput="const old = this; setTimeout(() => { const n = document.createElement('input'); n.id = 'swap'; n.value = old.value.toUpperCase(); old.replaceWith(n); }, 0)">
  <iframe id="frm" srcdoc="<input id=&quot;inner&quot; maxlength=&quot;4&quot;>" style="width:300px;height:80px"></iframe>
  <iframe id="frmlate" srcdoc="<body><script>setTimeout(function () { var i = document.createElement(&quot;input&quot;); i.id = &quot;inner2&quot;; i.maxLength = 4; document.body.appendChild(i); }, 400);</script></body>" style="width:300px;height:80px"></iframe>
  <input id="vanish" oninput="this.remove()">
  <div id="late"></div>
  <script>
    setTimeout(() => {
      document.getElementById("late").innerHTML =
        '<button class="later" type="button">a</button><button class="later" type="button">b</button>';
    }, 400);
  </script>
</body></html>`;

const OTHER = `<!doctype html>
<html><head><title>other</title></head><body>
  <input id="nav" value="ANOTHER PAGE">
  <button class="multi" type="button">x</button>
</body></html>`;

let server: http.Server;
let base: string;
let workspace: string;

beforeAll(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "act-fill-"));
  server = http.createServer((req, res) => {
    if (req.url === "/nocontent") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(req.url === "/other" ? OTHER : PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(workspace, { recursive: true, force: true });
});

async function run(steps: ActStep[]): Promise<ActResult> {
  return act({ url: base, steps, artifactsRoot: workspace, waitFor: "domcontentloaded", timeoutMs: 15_000 });
}

interface StepOutput {
  warning?: string;
  value?: string;
  value_length?: number;
  matched?: number;
}

function outputOf(r: ActResult, index: number): StepOutput | undefined {
  return r.steps[index]!.output as StepOutput | undefined;
}

describe("fill reads back what the field holds", () => {
  it("adds nothing to the step when the value landed", async () => {
    const r = await run([
      { type: "fill", selector: "#plain", value: "user@example.com" },
      { type: "fill", selector: "#ta", value: "line one\r\nline two" },
      { type: "fill", selector: "#ce", value: "editable text" },
    ]);
    expect(r.status).toBe("ok");
    for (const step of r.steps) {
      expect(step.status).toBe("ok");
      expect(step.output).toBeUndefined();
    }
  }, 60_000);

  it("empties a field that is given an empty text, and says when the page puts one back", async () => {
    const r = await run([
      { type: "fill", selector: "#plain", value: "typed" },
      { type: "fill", selector: "#plain", value: "" },
      { type: "fill", selector: "#ce", value: "typed" },
      { type: "fill", selector: "#ce", value: "" },
      { type: "fill", selector: "#controlled", value: "" },
    ]);
    expect(r.steps.map((s) => s.status)).toEqual(Array(5).fill("ok"));
    expect(r.steps.slice(0, 4).map((s) => s.output)).toEqual([undefined, undefined, undefined, undefined]);
    expect(outputOf(r, 4)).toMatchObject({ warning: expect.stringContaining("holds a different value"), value: "LOCKED" });
  }, 60_000);

  it("says what the field holds when it cut, rewrote or refused the value", async () => {
    const r = await run([
      { type: "fill", selector: "#max5", value: "1234567890" },
      { type: "fill", selector: "#controlled", value: "new" },
      { type: "fill", selector: "#upper", value: "abcdef" },
      { type: "fill", selector: "#phone", value: "5551234567" },
    ]);
    expect(r.status).toBe("ok");
    expect(r.steps.map((s) => s.status)).toEqual(["ok", "ok", "ok", "ok"]);
    expect(outputOf(r, 0)).toEqual({
      warning: expect.stringContaining("holds a different value"),
      value: "12345",
      value_length: 5,
    });
    expect(outputOf(r, 1)?.value).toBe("LOCKED");
    expect(outputOf(r, 2)?.value).toBe("ABC");
    expect(outputOf(r, 3)?.value).toBe("(555) 123-4567");
    expect(outputOf(r, 3)?.warning).toContain("holds a different value");
  }, 60_000);

  it("compares an editable element's text without its white space", async () => {
    const r = await run([{ type: "fill", selector: "#ce", value: "two  spaces\n\nand lines" }]);
    expect(r.steps[0]!.status).toBe("ok");
    expect(r.steps[0]!.output).toBeUndefined();
  }, 60_000);

  it("reads nothing back once the fill has navigated to another page", async () => {
    const r = await run([
      { type: "fill", selector: "#nav", value: "abc" },
      { type: "wait_for", selector: "title", state: "attached" },
      { type: "wait", ms: 300 },
    ]);
    expect(r.steps[0]!.status).toBe("ok");
    const steps = JSON.stringify(r.steps);
    expect(steps).not.toContain("ANOTHER PAGE");
  }, 60_000);

  it("still reads the field back when the fill only changes the address in place", async () => {
    const r = await run([
      { type: "fill", selector: "#push", value: "abcdefgh" },
      { type: "fill", selector: "#hash", value: "abcdefgh" },
    ]);
    expect(r.steps.map((s) => s.status)).toEqual(["ok", "ok"]);
    expect(outputOf(r, 0)?.value).toBe("abcd");
    expect(outputOf(r, 1)?.value).toBe("abcd");
  }, 60_000);

  it("still reads the field back when the fill starts a request that leaves the page in place", async () => {
    const r = await run([
      { type: "fill", selector: "#nocontent", value: "abcdefgh" },
      { type: "wait", ms: 300 },
    ]);
    expect(r.steps[0]!.status).toBe("ok");
    expect(outputOf(r, 0)?.value).toBe("abcd");
  }, 60_000);

  it("reads nothing back when the page rewrote its document during the fill", async () => {
    const r = await run([{ type: "fill", selector: "#rewrite", value: "abc" }]);
    expect(r.steps[0]!.status).toBe("ok");
    expect(JSON.stringify(r.steps)).not.toContain("REPLACED");
  }, 60_000);

  it("reads back the field a framework put in place of the one filled", async () => {
    const r = await run([{ type: "fill", selector: "#swap", value: "abc" }]);
    expect(r.steps[0]!.status).toBe("ok");
    expect(outputOf(r, 0)?.value).toBe("ABC");
  }, 60_000);

  it("reads back a field inside a frame", async () => {
    const r = await run([
      { type: "wait_for", selector: "#frm", state: "attached" },
      { type: "fill", selector: "#frm >> internal:control=enter-frame >> #inner", value: "abcdefgh" },
    ]);
    expect(r.steps.map((s) => s.status)).toEqual(["ok", "ok"]);
    expect(outputOf(r, 1)?.value).toBe("abcd");
  }, 60_000);

  it("reads back a field that appears in a frame after the step starts", async () => {
    const r = await run([
      { type: "wait_for", selector: "#frmlate", state: "attached" },
      { type: "fill", selector: "#frmlate >> internal:control=enter-frame >> #inner2", value: "abcdefgh" },
    ]);
    expect(r.steps.map((s) => s.status)).toEqual(["ok", "ok"]);
    expect(outputOf(r, 1)?.value).toBe("abcd");
  }, 60_000);

  it("waits out one read-back limit, not two, when the field removes itself", async () => {
    const r = await run([{ type: "fill", selector: "#vanish", value: "abc" }]);
    expect(r.steps[0]!.status).toBe("ok");
    expect(outputOf(r, 0)).toBeUndefined();
    expect(r.steps[0]!.duration_ms).toBeLessThan(3500);
  }, 60_000);

  it("shows only the start of a long value, with its full length", async () => {
    const r = await run([{ type: "fill", selector: "#long", value: "x".repeat(200) }]);
    const out = outputOf(r, 0);
    expect(out?.value).toBe("x".repeat(100) + "…");
    expect(out?.value_length).toBe(150);
  }, 60_000);

  it("does not put a password or card field's value in the reply", async () => {
    const r = await run([
      { type: "fill", selector: "#pw", value: "hunter2-REAL" },
      { type: "fill", selector: "#card_number", value: "4242424242424242" },
    ]);
    expect(outputOf(r, 0)).toEqual({
      warning: expect.stringContaining("holds a different value"),
      value: "[redacted]",
      value_length: 4,
    });
    expect(outputOf(r, 1)?.value).toBe("[redacted]");
    const steps = JSON.stringify(r.steps);
    expect(steps).not.toContain("hunt");
    expect(steps).not.toContain("4242");
  }, 60_000);
});

describe("a selector that matches more than one element", () => {
  it("says how many a fill matched and which one it filled", async () => {
    const r = await run([{ type: "fill", selector: ".dupin", value: "dup" }]);
    expect(r.steps[0]!.status).toBe("ok");
    const out = outputOf(r, 0);
    expect(out?.matched).toBe(2);
    expect(out?.warning).toContain("matched 2 elements");
    expect(out?.warning).toContain("first");
    expect(out?.value).toBeUndefined();
  }, 60_000);

  it("counts elements that appeared while the click waited for them", async () => {
    const r = await run([{ type: "click", selector: ".later" }]);
    expect(r.steps[0]!.status).toBe("ok");
    expect(outputOf(r, 0)?.matched).toBe(2);
  }, 60_000);

  it("does not count elements the click itself added", async () => {
    const r = await run([{ type: "click", selector: ".adder" }]);
    expect(r.steps[0]!.status).toBe("ok");
    expect(r.steps[0]!.output).toBeUndefined();
  }, 60_000);

  it("says how many a click matched", async () => {
    const r = await run([
      { type: "click", selector: ".multi" },
      { type: "click", selector: "#single" },
    ]);
    expect(r.steps.map((s) => s.status)).toEqual(["ok", "ok"]);
    expect(outputOf(r, 0)?.matched).toBe(3);
    expect(outputOf(r, 0)?.warning).toContain("matched 3 elements");
    expect(r.steps[1]!.output).toBeUndefined();
  }, 60_000);
});
