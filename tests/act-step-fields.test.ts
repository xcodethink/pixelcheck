/**
 * An `act` step field that its step type does not read is reported.
 *
 * Every step shares one schema, so `timeout_ms` on a `wait` step or
 * `wait_for` on a `click` step passed the check and was then dropped when
 * the step was built: the call succeeded and said nothing. The argument
 * check now names such a field, using the step types each field's
 * description lists (`[goto/click/...] Per-action timeout`).
 *
 * The first group pins those description tags to what the tool really
 * keeps for each step type, so the two cannot drift apart.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const captured = vi.hoisted(() => ({ steps: [] as Record<string, unknown>[] }));

vi.mock("../src/core/primitives/act.js", () => ({
  act: vi.fn(async (opts: { steps: Record<string, unknown>[] }) => {
    captured.steps = opts.steps;
    return { status: "ok", url_final: "http://8.8.8.8/", steps: [] };
  }),
}));

import { actTool } from "../src/mcp/tools/act.js";
import { argProblems } from "../src/mcp/arg-check.js";

type Props = Record<string, { type?: string | string[]; description?: string; enum?: string[] }>;

const stepSchema = (actTool.inputSchema.properties as { steps: { items: { properties: Props } } }).steps.items;
const props = stepSchema.properties;
const kinds = props.type!.enum!;

/** The fields that say which option a select step chooses: exactly one of them. */
const CHOICES = ["label", "value", "index"];

/** The fields each step type cannot run without; a select step's choice is added to them. */
const REQUIRED: Record<string, Record<string, unknown>> = {
  goto: { url: "http://8.8.8.8/" },
  click: { selector: "#a" },
  fill: { selector: "#a", value: "v" },
  fill_secret: { selector: "#a", secret: "shop" },
  press: { key: "Enter" },
  hover: { selector: "#a" },
  select: { selector: "#a" },
  upload: { selector: "#a", files: ["package.json"] },
  drag: { from: "#a", to: "#b" },
  tab: { do: "switch", index: 0 },
  back: {},
  offline: {},
  wait: { ms: 1 },
  wait_for: { selector: "#a" },
  scroll: {},
  screenshot: {},
  act: { instruction: "do it" },
  note: { goal: "what is shown" },
};

/** The three ways to say which element a step works on: one at a time. */
const ELEMENT = ["selector", "find", "ref"];

function sample(field: string): unknown {
  if (field === "find") return { role: "button" };
  if (field === "url") return "http://8.8.8.8/";
  if (field === "wait_for") return "load";
  if (field === "state") return "visible";
  if (field === "on_dialog") return "accept";
  if (field === "field") return "username";
  const t = [props[field]!.type].flat()[0];
  return t === "number" ? 5 : t === "boolean" ? true : "x";
}

function tagged(field: string): Set<string> {
  const tags = new Set<string>();
  for (const m of (props[field]!.description ?? "").matchAll(/\[([a-z_]+(?:\/[a-z_]+)*)\]/g)) {
    for (const t of m[1]!.split("/")) tags.add(t);
  }
  return tags;
}

describe("act step fields: the description tags match what each step keeps", () => {
  beforeEach(() => {
    captured.steps = [];
  });

  it("has a required-field entry for every step type", () => {
    expect(Object.keys(REQUIRED).sort()).toEqual([...kinds].sort());
  });

  for (const kind of kinds) {
    it(`${kind}`, async () => {
      for (const field of Object.keys(props)) {
        if (field === "type") continue;
        const step: Record<string, unknown> = { type: kind, ...REQUIRED[kind], [field]: REQUIRED[kind]![field] ?? sample(field) };
        if (kind === "select" && !CHOICES.includes(field)) step.label = "x";
        if (field === "prompt_text") step.on_dialog = "accept";
        const tags = tagged(field);
        if (ELEMENT.includes(field) && tags.has(kind)) for (const other of ELEMENT) if (other !== field) delete step[other];
        captured.steps = [];
        const refused = await actTool.handler({ url: "http://8.8.8.8/", steps: [step] }).then(() => "", String);
        // Outside a session a number is read, and refused.
        const kept = captured.steps[0]?.[field] !== undefined || (field === "ref" && refused.includes("has a ref"));
        // A field without a tag is read by every step type.
        expect(kept, `${kind}.${field}: description says ${[...tags].join("/") || "nothing"}`).toBe(
          tags.size === 0 || tags.has(kind),
        );
      }
    });
  }
});

describe("argProblems names a step field its step type does not read", () => {
  const problems = (steps: Record<string, unknown>[]): string[] =>
    argProblems(actTool, { url: "http://8.8.8.8/", steps });

  it("timeout_ms on a wait step", () => {
    expect(problems([{ type: "wait", ms: 100, timeout_ms: 5000 }])).toEqual([
      "`steps[0].timeout_ms` is not used by a `wait` step and was ignored.",
    ]);
  });

  it("wait_for on a click step and url on a fill step, with their indexes", () => {
    expect(
      problems([
        { type: "goto", url: "http://8.8.8.8/" },
        { type: "click", selector: "#a", wait_for: "load" },
        { type: "fill", selector: "#a", value: "v", url: "http://8.8.8.8/" },
      ]),
    ).toEqual([
      "`steps[1].wait_for` is not used by a `click` step and was ignored.",
      "`steps[2].url` is not used by a `fill` step and was ignored.",
    ]);
  });

  it("says nothing about fields the step reads", () => {
    expect(
      problems([
        { type: "goto", url: "http://8.8.8.8/", wait_for: "load", timeout_ms: 1000 },
        { type: "press", key: "Tab", selector: "#a", timeout_ms: 1000 },
        { type: "scroll", selector: "#a", delta_y: 100, to_bottom: false, timeout_ms: 1000 },
        { type: "screenshot", label: "x", full_page: false },
        { type: "wait_for", selector: "#a", state: "hidden", timeout_ms: 1000 },
      ]),
    ).toEqual([]);
  });

  it("leaves an unknown step type to the schema check", () => {
    const found = problems([{ type: "swipe", selector: "#a" }]);
    expect(found.some((p) => p.includes("is not used by"))).toBe(false);
    expect(found.length).toBeGreaterThan(0);
  });
});
