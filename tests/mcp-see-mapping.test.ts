import { vi, describe, it, expect, afterEach, beforeEach } from "vitest";

// Mock the heavy core primitive + the persona loader so we can unit-test the
// MCP `see` wrapper's arg->options mapping and persona resolution without a
// browser or persona files on disk.
vi.mock("../src/core/primitives/see.js", () => ({
  see: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../src/core/persona.js", () => ({
  loadProjectPersonas: vi.fn(() => new Map()),
}));

import { seeTool } from "../src/mcp/tools/see.js";
import { see } from "../src/core/primitives/see.js";
import { loadProjectPersonas } from "../src/core/persona.js";
import { textOf } from "./helpers/reply-text.js";

const mockSee = vi.mocked(see);
const mockLoadPersonas = vi.mocked(loadProjectPersonas);

function lastOpts() {
  return mockSee.mock.calls.at(-1)![0] as Record<string, unknown>;
}

describe("MCP see — arg mapping + persona resolution", () => {
  beforeEach(() => {
    mockSee.mockClear();
    mockLoadPersonas.mockReset();
    mockLoadPersonas.mockReturnValue(new Map());
    // With a key a model answers the goal, so the goal reaches the primitive.
    vi.stubEnv("ANTHROPIC_API_KEY", "not-a-key");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("maps a minimal {url} and leaves optionals undefined", async () => {
    await seeTool.handler({ url: "https://example.com" });
    const o = lastOpts();
    expect(o.url).toBe("https://example.com");
    expect(o.goal).toBeUndefined();
    expect(o.waitFor).toBeUndefined();
    expect(o.viewport).toBeUndefined();
    expect(o.persona).toBeUndefined();
  });

  it("returns a JSON ToolResult", async () => {
    const res = await seeTool.handler({ url: "https://example.com" });
    const body = JSON.parse(textOf(res.content[0]));
    expect(body.ok).toBe(true);
  });

  it("treats a known wait literal as a literal, anything else as a selector", async () => {
    await seeTool.handler({ url: "https://example.com", wait_for: "networkidle" });
    expect(lastOpts().waitFor).toBe("networkidle");

    await seeTool.handler({ url: "https://example.com", wait_for: "#app.ready" });
    expect(lastOpts().waitFor).toEqual({ type: "selector", selector: "#app.ready" });
  });

  it("applies viewport only when BOTH width and height are given", async () => {
    await seeTool.handler({ url: "https://example.com", viewport_width: 390 });
    expect(lastOpts().viewport).toBeUndefined();

    await seeTool.handler({
      url: "https://example.com",
      viewport_width: 390,
      viewport_height: 844,
    });
    expect(lastOpts().viewport).toEqual({ width: 390, height: 844 });
  });

  it("maps zoom, and puts the close-up in the reply unless told not to", async () => {
    await seeTool.handler({ url: "https://example.com", zoom: { selector: ".price" } });
    expect(lastOpts().zoom).toEqual({ selector: ".price" });
    const region = { x: 0, y: 400, width: 600, height: 300 };
    await seeTool.handler({ url: "https://example.com", zoom: { region, scale: 3 } });
    expect(lastOpts().zoom).toEqual({ region, scale: 3 });
    await seeTool.handler({ url: "https://example.com", zoom: { find: { role: "heading", name: "Total" }, scale: 1 } });
    expect(lastOpts().zoom).toEqual({ find: { role: "heading", name: "Total" }, scale: 1 });
    await seeTool.handler({ url: "https://example.com" });
    expect(lastOpts()).not.toHaveProperty("zoom");

    const texts = async (args: object): Promise<number> => (await seeTool.handler({ url: "https://example.com", ...args })).content.length;
    const plain = await texts({});
    // The stand-in has no screenshot, so the reply says why there is no image.
    expect(await texts({ zoom: { selector: ".price" } })).toBe(plain + 1);
    expect(await texts({ zoom: { selector: ".price" }, inline_image: false })).toBe(plain);
  });

  it("numbers the controls only in a session, and says so before it opens the page", async () => {
    await expect(seeTool.handler({ url: "https://example.com", refs: true })).rejects.toThrow(/^Invalid arguments: `refs` needs a `session`/);
    expect(mockSee).not.toHaveBeenCalled();
    await seeTool.handler({ url: "https://example.com", refs: false });
    expect(lastOpts()).not.toHaveProperty("refs");
  });

  it.each([
    ["nothing to zoom in on", {}],
    ["an empty selector", { selector: " " }],
    ["both", { selector: ".price", region: { x: 0, y: 0, width: 1, height: 1 } }],
    ["an element named in two ways", { selector: ".price", find: { role: "button" } }],
    ["not an object", ".price"],
    ["half a region", { region: { x: 0, y: 0, width: 100 } }],
    ["an empty region", { region: { x: 0, y: 0, width: 0, height: 10 } }],
  ])("refuses a zoom with %s before it opens the page", async (_what, zoom) => {
    await expect(seeTool.handler({ url: "https://example.com", zoom })).rejects.toThrow(/^Invalid arguments: zoom/);
    expect(mockSee).not.toHaveBeenCalled();
  });

  it("takes a control's number for a close-up only in a session, and no number as a selector", async () => {
    const zoomed = (zoom: object) => seeTool.handler({ url: "https://example.com", zoom });
    await expect(zoomed({ ref: "e8" })).rejects.toThrow(/^Invalid arguments: zoom\.ref is a number that only holds in a `session`/);
    await expect(zoomed({ selector: "e8" })).rejects.toThrow(/zoom\.selector is e8, the number of an element in a list.*"ref": "e8"/);
    await expect(zoomed({ find: { name: "Save" } })).rejects.toThrow(/zoom\.find\.role/);
    expect(mockSee).not.toHaveBeenCalled();
  });

  it("threads through goal + boolean + cache options", async () => {
    await seeTool.handler({
      url: "https://example.com",
      goal: "is the CTA visible?",
      full_page: false,
      include_dom: false,
      include_console: true,
      headless: false,
      cache: false,
      cache_bust: true,
      cache_ttl_ms: 5000,
      timeout_ms: 12000,
    });
    const o = lastOpts();
    expect(o.goal).toBe("is the CTA visible?");
    expect(o.fullPage).toBe(false);
    expect(o.includeDom).toBe(false);
    expect(o.includeConsole).toBe(true);
    expect(o.headless).toBe(false);
    expect(o.cache).toBe(false);
    expect(o.cacheBust).toBe(true);
    expect(o.cacheTtlMs).toBe(5000);
    expect(o.timeoutMs).toBe(12000);
  });

  it("resolves persona viewport/locale/timezone hints when the id matches", async () => {
    mockLoadPersonas.mockReturnValue(
      new Map([
        [
          "jp-mobile",
          {
            id: "jp-mobile",
            viewport: { width: 390, height: 844 },
            locale: "ja-JP",
            timezone: "Asia/Tokyo",
          },
        ],
      ]) as unknown as ReturnType<typeof loadProjectPersonas>,
    );
    await seeTool.handler({ url: "https://example.com", persona: "jp-mobile" });
    expect(lastOpts().persona).toMatchObject({
      id: "jp-mobile",
      viewport: { width: 390, height: 844 },
      locale: "ja-JP",
      timezone: "Asia/Tokyo",
    });
  });

  it("passes no persona when the id is unknown, and says so", async () => {
    mockLoadPersonas.mockReturnValue(new Map());
    const res = await seeTool.handler({ url: "https://example.com", persona: "ghost" });
    // With the id, the result would name a persona that was not applied.
    expect(lastOpts().persona).toBeUndefined();
    // The call still runs; the reply's last block says the persona was not applied.
    expect(res.content).toHaveLength(2);
    expect(textOf(res.content[1])).toMatch(/^Persona "ghost" was not found, so this call used no persona/);
  });
});
