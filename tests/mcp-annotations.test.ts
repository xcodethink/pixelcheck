/**
 * `tools/list` carries MCP annotations derived from each tool's side effects.
 *
 * Clients decide whether a call needs the user's approval from these. The
 * spec defaults are `readOnlyHint: false`, `destructiveHint: true` and
 * `openWorldHint: true`, so a missing field reads as the cautious value and
 * the expectations below are spelled out per tool.
 */

import { describe, it, expect } from "vitest";
import { ALL_TOOLS } from "../src/mcp/server.js";
import { toMcpTool, toolAnnotations } from "../src/mcp/annotations.js";

const EXPECTED: Record<
  string,
  { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint: boolean }
> = {
  // Local reads only.
  list_personas: { readOnlyHint: true, openWorldHint: false },
  list_scenarios: { readOnlyHint: true, openWorldHint: false },
  list_capabilities: { readOnlyHint: true, openWorldHint: false },
  get_last_report: { readOnlyHint: true, openWorldHint: false },
  // doctor launches the browser and checks the key with the Anthropic API;
  // with { fix: true } it adds a missing browser to Playwright's shared cache.
  doctor: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  // Open or fetch pages without acting on them.
  see: { readOnlyHint: true, openWorldHint: true },
  judge: { readOnlyHint: true, openWorldHint: true },
  extract: { readOnlyHint: true, openWorldHint: true },
  diagnose: { readOnlyHint: true, openWorldHint: true },
  compare: { readOnlyHint: true, openWorldHint: true },
  calibrate_critic: { readOnlyHint: true, openWorldHint: true },
  // Closes browsers PixelCheck opened: what they held is gone, nothing outside is touched.
  session: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  // Gives a browser to a person, and may open its page again for that. Waiting for them changes nothing.
  handoff: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  wait_for_human: { readOnlyHint: true, openWorldHint: false },
  // Click, type and submit on the page.
  act: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  audit_url: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  explore_url: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  // Runs the project's own code, which may do anything its user may.
  run_tests: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  // Reads the record of a job.
  job_status: { readOnlyHint: true, openWorldHint: false },
  // Ends work that is under way: what it had not finished is not done.
  job_cancel: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
};

describe("tools/list annotations", () => {
  it("covers every registered tool", () => {
    expect(ALL_TOOLS.map((t) => t.name).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  for (const tool of ALL_TOOLS) {
    it(`${tool.name}: ${JSON.stringify(EXPECTED[tool.name])}`, () => {
      expect(toMcpTool(tool).annotations).toEqual(EXPECTED[tool.name]);
    });
  }

  it("keeps the spec-compliant Tool shape and nothing internal", () => {
    for (const tool of ALL_TOOLS) {
      expect(Object.keys(toMcpTool(tool)).sort()).toEqual(
        ["annotations", "description", "inputSchema", "name"],
      );
    }
  });

  it("never marks a state-changing tool read-only", () => {
    expect(toolAnnotations(["navigation", "state_changing"]).readOnlyHint).toBe(false);
    expect(toolAnnotations(["fs_reads"]).openWorldHint).toBe(false);
  });
});
