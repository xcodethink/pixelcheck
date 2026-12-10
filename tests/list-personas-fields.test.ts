/**
 * `list_personas` returns each persona's locale and viewport.
 *
 * Result contract 2.0.0 added the two fields so an agent can pick a persona
 * by language or screen size, but the tool did not fill them: the agent had
 * to guess from the id. The values must be the persona files' own.
 */

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { listPersonasTool } from "../src/mcp/tools/list-personas.js";

interface Summary {
  id: string;
  locale?: string;
  viewport?: { width: number; height: number };
}

const bundledDir = path.resolve(__dirname, "..", "personas");

function bundled(): Map<string, { locale: string; viewport?: { width: number; height: number } }> {
  const out = new Map();
  for (const file of fs.readdirSync(bundledDir).filter((f) => f.endsWith(".yaml"))) {
    const p = parseYaml(fs.readFileSync(path.join(bundledDir, file), "utf-8")) as {
      id: string;
      locale: string;
      viewport?: { width: number; height: number };
    };
    out.set(p.id, { locale: p.locale, viewport: p.viewport });
  }
  return out;
}

describe("list_personas fields", () => {
  it("gives every persona its locale and, when the file pins one, its viewport", async () => {
    const res = await listPersonasTool.handler({ personas_dir: bundledDir });
    const list = JSON.parse(res.content[0]!.text) as Summary[];
    const files = bundled();
    expect(list.map((p) => p.id).sort()).toEqual([...files.keys()].sort());
    for (const p of list) {
      const want = files.get(p.id)!;
      expect(`${p.id}: ${p.locale}`).toBe(`${p.id}: ${want.locale}`);
      expect(p.viewport, p.id).toEqual(want.viewport);
    }
  });

  it("finds viewports in the bundled set (so the check above is not vacuous)", async () => {
    const res = await listPersonasTool.handler({ personas_dir: bundledDir });
    const list = JSON.parse(res.content[0]!.text) as Summary[];
    expect(list.filter((p) => p.viewport).length).toBeGreaterThan(0);
  });

  it("says where the list comes from", () => {
    expect(listPersonasTool.description).toContain("otherwise the bundled personas");
  });
});
