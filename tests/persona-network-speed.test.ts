/**
 * A persona's network speed reaches the page.
 *
 * Every bundled persona names one (`network_profile`), but the persona
 * schema did not have the field, so it was dropped when the file was read
 * and no page was ever slowed down. `network_profile: "none"` on a call
 * keeps the persona and opens the page at full speed.
 *
 * The browser side is covered in tests/integration/persona-network-speed.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/core/primitives/see.js", () => ({ see: vi.fn(async () => ({ ok: true })) }));
vi.mock("../src/core/primitives/act.js", () => ({ act: vi.fn(async () => ({ ok: true })) }));
vi.mock("../src/core/primitives/extract.js", () => ({ extract: vi.fn(async () => ({ ok: true })) }));
vi.mock("../src/core/primitives/judge.js", () => ({ judge: vi.fn(async () => ({ ok: true })) }));
vi.mock("../src/core/primitives/compare.js", () => ({ compare: vi.fn(async () => ({ ok: true })) }));
vi.mock("../src/core/primitives/diagnose.js", () => ({ diagnose: vi.fn(async () => ({ ok: true })) }));

import { act } from "../src/core/primitives/act.js";
import { compare } from "../src/core/primitives/compare.js";
import { diagnose } from "../src/core/primitives/diagnose.js";
import { extract } from "../src/core/primitives/extract.js";
import { judge } from "../src/core/primitives/judge.js";
import { see } from "../src/core/primitives/see.js";
import { NETWORK_PROFILES } from "../src/core/network-profiles.js";
import { loadPersonas, resolveBundledPersonasDir } from "../src/core/persona.js";
import { argProblems } from "../src/mcp/arg-check.js";
import { loadPersonaHints } from "../src/mcp/helpers.js";
import { ALL_TOOLS } from "../src/mcp/server.js";

const SLOW = "vn-vietnamese-free-mobile";
const url = "https://example.com";

/** The page tools, with a call to each and the persona that call hands on. */
const TOOLS: Record<string, { args: Record<string, unknown>; personas: () => unknown[] }> = {
  see: { args: { url, persona: SLOW }, personas: () => [vi.mocked(see).mock.lastCall![0].persona] },
  act: { args: { url, steps: [], persona: SLOW }, personas: () => [vi.mocked(act).mock.lastCall![0].persona] },
  extract: {
    args: { url, instruction: "x", schema: { type: "object" }, persona: SLOW },
    personas: () => [vi.mocked(extract).mock.lastCall![0].persona],
  },
  judge: { args: { url, persona: SLOW }, personas: () => [vi.mocked(judge).mock.lastCall![0].persona] },
  diagnose: { args: { url, persona: SLOW }, personas: () => [vi.mocked(diagnose).mock.lastCall![0].persona] },
  compare: {
    args: { a: { url, persona: SLOW }, b: { url, persona: SLOW } },
    personas: () => {
      const opts = vi.mocked(compare).mock.lastCall![0];
      return [opts.a.persona, opts.b.persona];
    },
  },
};

describe("a persona's network speed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The primitives that call a model are the ones replaced here.
    vi.stubEnv("ANTHROPIC_API_KEY", "not-a-key");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is read from every bundled persona, and is one the browser can be given", async () => {
    const personas = [...loadPersonas(resolveBundledPersonasDir()!).values()];
    expect(personas.length).toBeGreaterThan(0);
    const unknown = personas.filter((p) => !Object.hasOwn(NETWORK_PROFILES, p.network_profile ?? "")).map((p) => p.id);
    expect(unknown).toEqual([]);
    expect(new Set(personas.map((p) => p.network_profile))).toEqual(new Set(["broadband", "4g", "3g"]));
  });

  it("is among the hints of a page tool", async () => {
    expect((await loadPersonaHints(SLOW)).hints).toMatchObject({ id: SLOW, network_profile: "3g" });
  });

  for (const [name, { args, personas }] of Object.entries(TOOLS)) {
    it(`reaches ${name}, unless network_profile is "none"`, async () => {
      const tool = ALL_TOOLS.find((t) => t.name === name)!;
      await tool.handler(args);
      for (const p of personas()) expect(p).toMatchObject({ id: SLOW, network_profile: "3g" });

      const off = { ...args, network_profile: "none" };
      expect(argProblems(tool, off)).toEqual([]);
      await tool.handler(off);
      for (const p of personas()) {
        expect(p).toMatchObject({ id: SLOW, locale: "vi-VN" });
        expect((p as { network_profile?: string }).network_profile).toBeUndefined();
      }
    });
  }

  it("says that another network_profile was not used", () => {
    const seeTool = ALL_TOOLS.find((t) => t.name === "see")!;
    expect(argProblems(seeTool, { url, network_profile: "3g" })).toEqual([
      '`network_profile` must be one of "none", not the string "3g".',
    ]);
  });
});
