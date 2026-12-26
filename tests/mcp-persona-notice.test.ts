/**
 * A persona id that does not exist is not an error, and is not silent
 * either.
 *
 * Six page tools used to keep their own copy of the persona lookup. An
 * unknown id became a bare `{ id }` hint, so the call ran with the default
 * viewport, locale and timezone while its reply named the persona as if
 * it had been applied. `audit_url` and `explore_url` fell back to another
 * persona without saying so. The calls still run the same way; the reply
 * now ends with a text block that says what was used and which ids exist,
 * and the result no longer names the persona that was not applied.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as os from "node:os";

const state = vi.hoisted(() => ({
  dir: "",
  personas: new Map<string, unknown>(),
  loadError: undefined as Error | undefined,
}));

// Partial: the default-persona rule stays real, only the disk access is faked.
vi.mock("../src/core/persona.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/persona.js")>()),
  resolvePersonasDir: () => state.dir,
  loadPersonas: vi.fn(async () => {
    if (state.loadError) throw state.loadError;
    return state.personas;
  }),
}));

// The page tools' primitives, replaced so no browser or model runs.
vi.mock("../src/core/primitives/see.js", () => ({ see: vi.fn(async () => ({ ok: true })) }));
vi.mock("../src/core/primitives/act.js", () => ({ act: vi.fn(async () => ({ ok: true })) }));
vi.mock("../src/core/primitives/extract.js", () => ({ extract: vi.fn(async () => ({ ok: true })) }));
vi.mock("../src/core/primitives/judge.js", () => ({ judge: vi.fn(async () => ({ ok: true })) }));
vi.mock("../src/core/primitives/compare.js", () => ({ compare: vi.fn(async () => ({ ok: true })) }));
vi.mock("../src/core/primitives/diagnose.js", () => ({ diagnose: vi.fn(async () => ({ ok: true })) }));

// The audit pipeline, replaced: the presets only need a finished run back.
const runAudit = vi.hoisted(() => vi.fn());
vi.mock("../src/core/runner.js", () => ({ runAudit }));
vi.mock("../src/core/reporter.js", () => ({ writeJsonReport: () => "/reports/run/audit.json" }));
vi.mock("../src/core/reporter-spa.js", () => ({ writeSpaReport: () => "/reports/run/audit-explorer.html" }));
// Saving a run to history writes ./reports/history.db in the working directory.
vi.mock("../src/mcp/history-save.js", () => ({ saveMcpAuditToHistory: vi.fn(async () => undefined) }));

import {
  loadPersonaHints,
  resolvePersonaWithNotice,
  withPersonaNotice,
} from "../src/mcp/helpers.js";
import { textResult, type ToolContent, type ToolResult } from "../src/mcp/result.js";
import { seeTool } from "../src/mcp/tools/see.js";
import { actTool } from "../src/mcp/tools/act.js";
import { extractTool } from "../src/mcp/tools/extract.js";
import { judgeTool } from "../src/mcp/tools/judge.js";
import { compareTool } from "../src/mcp/tools/compare.js";
import { diagnoseTool } from "../src/mcp/tools/diagnose.js";
import { auditUrlTool } from "../src/mcp/tools/audit-url.js";
import { exploreUrlTool } from "../src/mcp/tools/explore-url.js";
import type { Persona } from "../src/core/types.js";
import { textOf } from "./helpers/reply-text.js";

const JP = {
  id: "jp-japanese-pro-desktop",
  country: "JP",
  device_class: "desktop",
  viewport: { width: 1440, height: 900 },
  locale: "ja-JP",
  timezone: "Asia/Tokyo",
};
const VN = { id: "vn-vietnamese-free-mobile", country: "VN", device_class: "mobile" };

const NOT_FOUND =
  'Persona "ghost" was not found, so this call used no persona: locale en-US, timezone UTC, ' +
  "and viewport 1280x800 unless the call set one. Known ids: jp-japanese-pro-desktop, vn-vietnamese-free-mobile. " +
  "list_personas describes them.";

beforeEach(() => {
  state.dir = os.tmpdir();
  state.personas = new Map<string, unknown>([
    [VN.id, VN],
    [JP.id, JP],
  ]);
  state.loadError = undefined;
  // The primitives that call a model are the ones replaced here.
  vi.stubEnv("ANTHROPIC_API_KEY", "not-a-key");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("loadPersonaHints", () => {
  it("returns nothing when no persona is given", async () => {
    expect(await loadPersonaHints(undefined)).toEqual({});
  });

  it("returns the persona's viewport, locale and timezone, with no notice", async () => {
    expect(await loadPersonaHints(JP.id)).toEqual({
      hints: {
        id: JP.id,
        viewport: JP.viewport,
        locale: "ja-JP",
        timezone: "Asia/Tokyo",
        network_profile: undefined,
      },
    });
  });

  it("gives no hints for an unknown id and says what was used instead", async () => {
    expect(await loadPersonaHints("ghost")).toEqual({ notice: NOT_FOUND });
  });

  it("quotes the caller's id and cuts a long one short", async () => {
    const odd = 'a"b\nc';
    expect((await loadPersonaHints(odd)).notice).toMatch(/^Persona "a\\"b\\nc" was not found, /);
    const long = "x".repeat(200);
    expect((await loadPersonaHints(long)).notice).toContain(`Persona "${"x".repeat(79)}…" was not found`);
  });

  it("says so when the persona folder does not exist", async () => {
    state.dir = "/nonexistent/personas-folder";
    const r = await loadPersonaHints("ghost");
    expect(r.hints).toBeUndefined();
    expect(r.notice).toBe(
      'Persona "ghost" was not found: the persona folder /nonexistent/personas-folder does not exist, ' +
        "so this call used no persona: locale en-US, timezone UTC, and viewport 1280x800 unless the call set one.",
    );
  });

  it("says so when the personas cannot be loaded", async () => {
    state.loadError = new Error("Duplicate persona id \"x\" in a.yaml and b.yaml");
    const r = await loadPersonaHints(JP.id);
    expect(r.hints).toBeUndefined();
    expect(r.notice).toBe(
      `Persona "${JP.id}" could not be loaded (Duplicate persona id "x" in a.yaml and b.yaml), ` +
        "so this call used no persona: locale en-US, timezone UTC, and viewport 1280x800 unless the call set one.",
    );
  });

  it("keeps the cause when an invalid persona file lists it on the lines below the file name", async () => {
    // The shape loadPersonaFile throws: the file on line 1, one failing field per line after it.
    state.loadError = new Error(
      "Invalid persona broken.yaml:\n  - viewport.width: Expected number, received string\n  - locale: Required",
    );
    const r = await loadPersonaHints(JP.id);
    expect(r.hints).toBeUndefined();
    expect(r.notice).toBe(
      `Persona "${JP.id}" could not be loaded (Invalid persona broken.yaml: ` +
        "viewport.width: Expected number, received string; locale: Required), " +
        "so this call used no persona: locale en-US, timezone UTC, and viewport 1280x800 unless the call set one.",
    );
  });

  it("caps a long load error at 400 characters", async () => {
    state.loadError = new Error(`Invalid persona broken.yaml:\n${"  - field: bad\n".repeat(100)}`);
    const r = await loadPersonaHints(JP.id);
    const reason = /could not be loaded \((.*)\), so this call/.exec(r.notice ?? "")?.[1] ?? "";
    expect(reason.length).toBe(400);
    expect(reason.endsWith("…")).toBe(true);
  });
});

describe("resolvePersonaWithNotice (audits)", () => {
  const personas = new Map<string, Persona>([
    [VN.id, VN as unknown as Persona],
    [JP.id, JP as unknown as Persona],
  ]);

  it("says nothing when the id exists or none was given", () => {
    expect(resolvePersonaWithNotice(personas, JP.id)).toEqual({ persona: JP });
    expect(resolvePersonaWithNotice(personas, undefined).notice).toBeUndefined();
  });

  it("names the persona the run fell back to", () => {
    const r = resolvePersonaWithNotice(personas, "ghost");
    // The fallback is a desktop persona, not whichever was loaded first.
    expect(r.persona.id).toBe(JP.id);
    expect(r.notice).toBe(
      `Persona "ghost" was not found, so the run used "${JP.id}" instead. ` +
        "Known ids: jp-japanese-pro-desktop, vn-vietnamese-free-mobile. list_personas describes them.",
    );
  });
});

describe("withPersonaNotice", () => {
  it("leaves the reply alone when the persona exists or none was given", async () => {
    const wrapped = withPersonaNotice(async () => textResult("body"));
    expect((await wrapped({ persona: JP.id })).content).toEqual([{ type: "text", text: "body" }]);
    expect((await wrapped({})).content).toHaveLength(1);
  });

  it("adds the notice as the last block, after the handler's own result", async () => {
    const wrapped = withPersonaNotice(async () => ({ ...textResult("body"), isError: true }));
    const res = await wrapped({ persona: "ghost" });
    expect(res.isError).toBe(true);
    expect(res.content.map((c) => c.text)).toEqual(["body", NOT_FOUND]);
  });
});

describe("every page tool says when its persona was not found", () => {
  const cases: Array<[string, (args: Record<string, unknown>) => Promise<ToolResult<ToolContent>>, Record<string, unknown>]> = [
    ["see", seeTool.handler, { url: "https://example.com" }],
    ["act", actTool.handler, { url: "https://example.com", steps: [] }],
    ["extract", extractTool.handler, { url: "https://example.com", instruction: "title" }],
    ["judge", judgeTool.handler, { url: "https://example.com" }],
    ["diagnose", diagnoseTool.handler, { url: "https://example.com", goal: "sign up" }],
  ];

  it.each(cases)("%s", async (_name, handler, args) => {
    const res = await handler({ ...args, persona: "ghost" });
    expect(textOf(res.content.at(-1))).toBe(NOT_FOUND);
    const ok = await handler({ ...args, persona: JP.id });
    expect(ok.content).toHaveLength(1);
  });

  it("compare, for each side", async () => {
    const res = await compareTool.handler({
      a: { url: "https://example.com", persona: "ghost" },
      b: { url: "https://example.org", persona: JP.id },
    });
    expect(textOf(res.content.at(-1))).toBe(`Side a: ${NOT_FOUND}`);
    const both = await compareTool.handler({
      a: { url: "https://example.com", persona: "ghost" },
      b: { url: "https://example.org", persona: "ghost" },
    });
    expect(textOf(both.content.at(-1))).toBe(`Side a: ${NOT_FOUND}\nSide b: ${NOT_FOUND}`);
  });
});

describe("audit_url and explore_url say which persona they used instead", () => {
  beforeEach(() => {
    runAudit.mockReset();
    runAudit.mockImplementation(async (opts: { matrix: Array<{ personaId: string }> }) => ({
      audit: {
        run_id: "run",
        results: [{ status: "pass", overall_score: 8, issues: [], persona_id: opts.matrix[0]!.personaId }],
        summary: { total_cost_usd: 0, critical_issues: 0 },
      },
      executionFailures: [],
      warnings: [],
    }));
  });

  const fellBack =
    `Persona "ghost" was not found, so the run used "${JP.id}" instead. ` +
    "Known ids: jp-japanese-pro-desktop, vn-vietnamese-free-mobile. list_personas describes them.";

  it.each([
    ["audit_url", auditUrlTool.handler],
    ["explore_url", exploreUrlTool.handler],
  ])("%s", async (_name, handler) => {
    const args = { url: "https://example.com", goal: "sign up", judge_by: "model" };
    const res = await handler({ ...args, persona: "ghost" });
    expect(runAudit.mock.calls.at(-1)![0].matrix[0].personaId).toBe(JP.id);
    expect(res.content.at(-1)!.text).toBe(fellBack);
    const ok = await handler({ ...args, persona: JP.id });
    expect(runAudit.mock.calls.at(-1)![0].matrix[0].personaId).toBe(JP.id);
    expect(ok.content).toHaveLength(1);
  });
});
