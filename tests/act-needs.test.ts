/**
 * What an `act` step needs besides a browser, the component and a key, is
 * asked for before a browser is opened.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { launched, component } = vi.hoisted(() => ({ launched: vi.fn(), component: vi.fn() }));
vi.mock("../src/core/stagehand-wrapper.js", async (original) => ({
  ...(await original<object>()),
  launchChromiumWithCdp: async () => {
    launched();
    throw new Error("a browser was launched");
  },
}));
vi.mock("../src/core/agent-component.js", async (original) => ({ ...(await original<object>()), requireAgentComponent: component }));

import { act, type ActStep } from "../src/core/primitives/act.js";

let artifactsRoot: string;
beforeEach(() => {
  artifactsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "act-needs-"));
  launched.mockReset();
  component.mockReset().mockResolvedValue(class {});
  vi.stubEnv("ANTHROPIC_API_KEY", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(artifactsRoot, { recursive: true, force: true });
});

const run = (steps: ActStep[], engine?: "stagehand") => act({ url: "http://127.0.0.1:9/", steps, engine, artifactsRoot });
const CLICK: ActStep = { type: "act", instruction: "Click Save" };

it("a missing key is told before a browser is opened", async () => {
  const result = await run([{ type: "click", selector: "#a" }, CLICK]);
  expect(result.error).toMatch(/^ANTHROPIC_API_KEY is not set/);
  expect(result.steps).toEqual([]);
  expect(launched).not.toHaveBeenCalled();
});

it("a missing component is told first, since its message names the key too", async () => {
  component.mockRejectedValue(new Error("Stagehand not installed."));
  expect((await run([CLICK])).error).toBe("Stagehand not installed.");
});

it("only the instructions need the key, not the component's browser with fixed steps", async () => {
  await run([{ type: "click", selector: "#a" }], "stagehand");
  expect(launched).toHaveBeenCalledOnce();
});
