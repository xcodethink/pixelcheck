/**
 * What a natural-language step does to the page when its main path fails.
 *
 * The step has other ways to try: a rewritten instruction, the author's
 * selector, a selector found on the page, and computer use. Two things must
 * hold on a real page:
 * - An action that may already have happened is not done again. A form sent
 *   twice is an order placed twice.
 * - A step is a pass only when what it asks for was done. The selector
 *   layers can only click, so an instruction to type is not theirs.
 *
 * The page counts its clicks. The agent is a stand-in that drives the same
 * page, except in one test: that one uses the real component with a stand-in
 * for the model on 127.0.0.1. No key is needed.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { loadPersonaFile } from "../../src/core/persona.js";
import { createStagehandWrapper, type StagehandLike } from "../../src/core/stagehand-wrapper.js";
import type { Step, StepResult } from "../../src/core/types.js";
import { executeStep, type StepContext } from "../../src/handlers/index.js";

const PAGE = `<!doctype html><html lang="en"><title>Shop</title>
<h1>Tea</h1>
<label>Name <input id="name"></label>
<label><input type="checkbox" id="terms" checked> I accept the terms</label>
<label>Country <select id="country"><option>Vietnam</option><option>Canada</option></select></label>
<p id="total">Total: 9 USD</p>
<button id="order">Place order</button> <button id="save">Save</button>
<div style="position:relative"><button id="covered">Covered</button>
<div style="position:absolute;inset:0;background:#fff"></div></div>
<script>
  globalThis.clicks = {};
  addEventListener("click", (e) => { clicks[e.target.id] = (clicks[e.target.id] ?? 0) + 1; });
</script></html>`;

const persona = loadPersonaFile(path.resolve("personas/us-english-free-mobile.yaml"));
/** What the component says when it finds no element: nothing was done. */
const notFound = (): Error => new Error("Could not find an element for the given xPath(s): xpath=/html/body/button");

let server: http.Server;
let base: string;
let browser: Browser;
let page: Page;

beforeAll(async () => {
  server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  browser = await chromium.launch({ headless: true });
});

afterAll(async () => {
  await browser?.close();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(async () => {
  await page?.close();
  page = await browser.newPage();
  page.setDefaultTimeout(3_000);
  await page.goto(base);
});

type Agent = Partial<Pick<StagehandLike, "act" | "observe">>;

/** Run one `act` step on `on`, with `agent` in the component's place. */
async function run(step: Partial<Extract<Step, { type: "act" }>>, agent: Agent, on: Page = page): Promise<StepResult> {
  const ctx = {
    page: on,
    stagehand: { act: async () => ({ success: true }), observe: async () => [], ...agent },
    recorder: { screenshot: async () => ({ filepath: "x.png", sha256: "x" }), drainConsoleErrors: () => [] },
    persona,
    scenario: { id: "s", name: "s", steps: [] },
    models: { default: "m", critic: "m", computerUse: "m" },
    store: {},
    criticResults: [],
    cost: { value: 0 },
    stripeSecrets: {},
    diffResults: [],
  } as unknown as StepContext;
  return executeStep({ id: "a", type: "act", retry: 0, ...step } as Step, ctx);
}

const clicks = (id: string, on: Page = page): Promise<number> =>
  on.evaluate((i) => (globalThis as unknown as { clicks: Record<string, number> }).clicks[i] ?? 0, id);

describe("an action that may already have happened", () => {
  it("is not done again when the main path clicks and then times out", async () => {
    const result = await run(
      { instruction: "Click Place order", selector_hint: "#order" },
      {
        act: async () => {
          await page.click("#order");
          throw new Error("act() timed out after 30000ms");
        },
        observe: async () => [{ selector: "#order", method: "click" }] as never,
      },
    );
    expect(await clicks("order")).toBe(1);
    expect(result.status).not.toBe("pass");
    expect(result.error).toMatch(/^timeout_maybe_applied: /);
    expect(result.error).toContain("act() timed out after 30000ms");
  });

  it("is not done again when a rewritten instruction clicks and then fails", async () => {
    let call = 0;
    const result = await run(
      { instruction: "Click Place order", fallback: "fail" },
      {
        act: async () => {
          if (call++ === 0) throw notFound();
          await page.click("#order");
          throw new Error("CDP connection closed: transport closed");
        },
        observe: async () => [{ selector: "#order", method: "click" }] as never,
      },
    );
    expect(call).toBe(2);
    expect(await clicks("order")).toBe(1);
    expect(result.status).not.toBe("pass");
    expect(result.error).toMatch(/^timeout_maybe_applied: /);
  });

  it.skipIf(process.env.PIXELCHECK_TEST_WITHOUT_AGENT === "1")(
    "is not done again when the real component clicks and its next model call fails",
    async () => {
      // An instruction can take two actions, with a model call between them.
      // The error of the second call says nothing about the first action.
      const asked: string[] = [];
      const model = http.createServer((req, res) => {
        let body = "";
        req.on("data", (d) => (body += d)).on("end", () => {
          asked.push(body);
          const json = (status: number, reply: unknown): void => {
            res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(reply));
          };
          const id = /\[(\d+-\d+)\] button: Place order/.exec(body)?.[1];
          if (asked.length > 1 || !id) {
            return json(400, { type: "error", error: { type: "invalid_request_error", message: "stand-in refuses" } });
          }
          const request = JSON.parse(body) as { model: string; tools?: Array<{ name: string }> };
          const answer = {
            action: { elementId: id, description: "Place order button", method: "click", arguments: [] },
            twoStep: true,
          };
          const tool = request.tools?.[0];
          json(200, {
            id: "m1",
            type: "message",
            role: "assistant",
            model: request.model,
            content: tool
              ? [{ type: "tool_use", id: "t1", name: tool.name, input: answer }]
              : [{ type: "text", text: JSON.stringify(answer) }],
            stop_reason: tool ? "tool_use" : "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 5 },
          });
        });
      });
      await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
      const saved = { url: process.env.ANTHROPIC_BASE_URL, key: process.env.ANTHROPIC_API_KEY };
      process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(model.address() as { port: number }).port}`;
      process.env.ANTHROPIC_API_KEY = "placeholder";
      const artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), "act-step-once-"));
      const session = await createStagehandWrapper({ persona, artifactsDir, apiKey: "placeholder" });
      try {
        await session.page.goto(base);
        const result = await run(
          { instruction: "Click Place order", selector_hint: "#order" },
          session.stagehand,
          session.page,
        );
        expect(asked.length).toBeGreaterThanOrEqual(2);
        expect(await clicks("order", session.page)).toBe(1);
        expect(result.status).not.toBe("pass");
        expect(result.error).toMatch(/^timeout_maybe_applied: /);
      } finally {
        await session.close();
        fs.rmSync(artifactsDir, { recursive: true, force: true });
        model.closeAllConnections();
        await new Promise<void>((r) => model.close(() => r()));
        for (const [name, value] of [["ANTHROPIC_BASE_URL", saved.url], ["ANTHROPIC_API_KEY", saved.key]] as const) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    },
  );
});

describe("a step the selector layers cannot do", () => {
  it("typing is not reported done after a click", async () => {
    const result = await run(
      { instruction: "Type hello into the name box", selector_hint: "#name", fallback: "fail" },
      {
        act: async () => {
          throw notFound();
        },
        observe: async () => [{ selector: "#name", method: "fill" }] as never,
      },
    );
    expect(result.status).not.toBe("pass");
    expect(await page.inputValue("#name")).toBe("");
    expect(await clicks("name")).toBe(0);
  });

  it("an element the page reader gave no action for is not clicked", async () => {
    const result = await run(
      { instruction: "Type hello into the name box", fallback: "fail" },
      {
        act: async () => {
          throw notFound();
        },
        observe: async () => [{ selector: "#name", description: "Name" }],
      },
    );
    expect(result.status).not.toBe("pass");
    expect(await clicks("name")).toBe(0);
  });

  it("an instruction split in two is not done when only its first half was", async () => {
    const asked: string[] = [];
    const result = await run(
      { instruction: "Fill in the name box with hello", fallback: "fail" },
      {
        act: async (arg) => {
          const { action } = arg as { action: string };
          asked.push(action);
          if (!action.startsWith("Click on the name box")) throw notFound();
          await page.click("#name");
          return { success: true };
        },
      },
    );
    expect(asked).toContain('Type "hello"');
    expect(result.status).not.toBe("pass");
    expect(result.error).toMatch(/^timeout_maybe_applied: /);
    expect(await page.inputValue("#name")).toBe("");
    // The first half was done once.
    expect(await clicks("name")).toBe(1);
  });

  it("choosing an option is not done by a click on the list", async () => {
    const result = await run(
      { instruction: "Choose Canada", selector_hint: "#country", fallback: "fail" },
      {
        act: async () => {
          throw notFound();
        },
      },
    );
    expect(result.status).not.toBe("pass");
    expect(await page.inputValue("#country")).toBe("Vietnam");
  });

  it("checking a fact is not done by a click on the text", async () => {
    const result = await run(
      { instruction: "Check the total is 5 USD", selector_hint: "#total", fallback: "fail" },
      {
        act: async () => {
          throw notFound();
        },
      },
    );
    expect(result.status).not.toBe("pass");
    expect(await clicks("total")).toBe(0);
  });
});

describe("a step the selector layers can do", () => {
  const cannot: Agent = {
    act: async () => {
      throw notFound();
    },
  };

  it("clicks the author's selector for a click", async () => {
    const result = await run({ instruction: "Click Save", selector_hint: "#save" }, cannot);
    expect(result.status).toBe("pass");
    expect(result.execution_method).toBe("selector_hint");
    expect(await clicks("save")).toBe(1);
  });

  it("clicks the element the page reader names for a click", async () => {
    const result = await run(
      { instruction: "Click Save", fallback: "fail" },
      { ...cannot, observe: async () => [{ selector: "#save", method: "click" }] as never },
    );
    expect(result.status).toBe("pass");
    expect(await clicks("save")).toBe(1);
  });

  it("leaves a box checked that already is", async () => {
    const result = await run({ instruction: "Check the terms box", selector_hint: "#terms" }, cannot);
    expect(result.status).toBe("pass");
    expect(await page.isChecked("#terms")).toBe(true);
  });

  it("goes on to the next way when the element cannot be clicked", async () => {
    // Another element covers it: nothing was clicked, so trying on is safe.
    const result = await run(
      { instruction: "Click Save", selector_hint: "#covered", fallback: "fail" },
      { ...cannot, observe: async () => [{ selector: "#save", method: "click" }] as never },
    );
    expect(result.status).toBe("pass");
    expect(await clicks("covered")).toBe(0);
    expect(await clicks("save")).toBe(1);
  });
});
