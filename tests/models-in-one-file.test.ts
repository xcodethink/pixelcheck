/**
 * Every model name in `src` is written in `src/core/models.ts`, and only there.
 *
 * The defaults were once written out in more than twenty places, comments and
 * help texts included, so moving to a newer model meant finding all of them,
 * and a missed one kept calling, or naming, the old model.
 */
import { describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

import { DEFAULT_MODELS, DEFAULT_STAGEHAND_MODEL, MODEL_PRICES, modelLabel } from "../src/core/models.js";
import { ProjectConfigSchema } from "../src/core/types.js";

vi.mock("../src/core/primitives/act.js", () => ({ act: vi.fn(async () => ({ ok: true })) }));
import { act } from "../src/core/primitives/act.js";
import { actTool } from "../src/mcp/tools/act.js";

const REPO = path.resolve(__dirname, "..");
const HOME = "src/core/models.ts";

/** A model id (`claude-sonnet-4-6`) or a model named with its version ("Sonnet 4.6"). */
const MODEL_NAME = /claude-(?:[a-z]+-)?\d[\w.-]*|\b(?:Opus|Sonnet|Haiku|Fable|Mythos) \d+(?:\.\d+)?/g;

/**
 * A file that others are changing at the moment. The entry has to go once the
 * file is clean: the test fails while it lists a name that is no longer there.
 */
const LEFT_FOR_NOW: Record<string, string[]> = {
  "src/core/primitives/act.ts": ["claude-sonnet-4-6", "claude-sonnet-4-6"],
};

/** The model names in `text`. */
function namesIn(text: string): string[] {
  return text.match(MODEL_NAME) ?? [];
}

describe("model names", () => {
  it("are recognised as an id and as a name with a version", () => {
    expect(namesIn('model: "claude-opus-4-6"')).toEqual(["claude-opus-4-6"]);
    expect(namesIn("Default claude-haiku-4-5-20251001.")).toHaveLength(1);
    expect(namesIn("2 vision calls with Sonnet 4.6, one")).toEqual(["Sonnet 4.6"]);
    expect(namesIn("the Opus planner; claude-code; ~/.claude-profiles")).toEqual([]);
  });

  it("are written in one file of src only", () => {
    const found: Record<string, string[]> = {};
    for (const name of fs.readdirSync(path.join(REPO, "src"), { recursive: true, encoding: "utf8" })) {
      if (!/\.(ts|js|mjs|html|json)$/.test(name)) continue;
      const file = path.posix.join("src", name.split(path.sep).join("/"));
      const names = namesIn(fs.readFileSync(path.join(REPO, file), "utf8"));
      if (file !== HOME && names.length > 0) found[file] = names;
    }
    expect(found).toEqual(LEFT_FOR_NOW);
  });

  it("in the docs, the scripts and the workflows are ids with a price", () => {
    const docs = ["README.md", "FAQ.md", "MIGRATION.md", "SECURITY.md", "PRIVACY.md"];
    for (const dir of ["docs", "docs/integration", "docs/contracts", "scripts", ".github/workflows"]) {
      for (const name of fs.readdirSync(path.join(REPO, dir))) if (/\.(md|ts|mjs|yml)$/.test(name)) docs.push(`${dir}/${name}`);
    }
    const wrong: string[] = [];
    for (const file of docs) {
      for (const name of namesIn(fs.readFileSync(path.join(REPO, file), "utf8"))) {
        if (!Object.hasOwn(MODEL_PRICES, name)) wrong.push(`${file}: ${name}`);
      }
    }
    // A name with a version ("Sonnet 4.6") goes stale with the next default: write the id, or the family alone.
    expect(wrong).toEqual([]);
  });

  it("in the workflow that measures prompt injection are the navigator's default", () => {
    const workflow = fs.readFileSync(path.join(REPO, ".github/workflows/injection-asr.yml"), "utf8");
    expect(namesIn(workflow)).toEqual([DEFAULT_MODELS.navigator, DEFAULT_MODELS.navigator]);
  });

  it("have a price for each default", () => {
    for (const id of [...Object.values(DEFAULT_MODELS), DEFAULT_STAGEHAND_MODEL]) expect(MODEL_PRICES, id).toHaveProperty([id]);
  });

  it("reach the configuration from that file", () => {
    const models = ProjectConfigSchema.parse({ project_name: "p", base_url: "https://example.com" }).models;
    expect(models).toEqual(DEFAULT_MODELS);
    // The same when the section is there and names only one of them.
    const partly = ProjectConfigSchema.parse({ project_name: "p", base_url: "https://example.com", models: { critic: "mine" } }).models;
    expect(partly).toEqual({ ...DEFAULT_MODELS, critic: "mine" });
  });

  it("reach a question in an act call, whatever the primitive's own default is", async () => {
    await actTool.handler({ url: "https://example.com/", steps: [{ type: "note", goal: "Is it open?" }] });
    expect(vi.mocked(act).mock.lastCall![0].criticModel).toBe(DEFAULT_MODELS.critic);
  });

  it("read as a name with a version", () => {
    expect(modelLabel("claude-sonnet-4-6")).toBe("Sonnet 4.6");
    expect(modelLabel("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(modelLabel("claude-opus-5")).toBe("Opus 5");
    expect(modelLabel("something-else")).toBe("something-else");
  });
});
