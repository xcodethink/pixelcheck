/**
 * A check that checks nothing must not load: a field the step does not have
 * was dropped without a word, and the step then passed whatever the page showed.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stringify } from "yaml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadScenarioFile } from "../src/core/scenario.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-checks-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

type Fields = Record<string, unknown>;

/** What loading the scenario says: the error, and the warnings. */
function load(scenario: Fields): { error: string; warnings: string[] } {
  const file = path.join(dir, "shop.yaml");
  fs.writeFileSync(file, stringify({ id: "shop", name: "Shop", priority: "P1", goal: "Look", applies_to: { personas: ["p"] }, ...scenario }));
  const warnings: string[] = [];
  try {
    loadScenarioFile(file, (text) => warnings.push(text));
    return { error: "", warnings };
  } catch (err) {
    return { error: (err as Error).message, warnings };
  }
}
const step = (fields: Fields) => load({ steps: [{ id: "prices", ...fields }] });
const criterion = (fields: Fields) =>
  load({ mode: "autonomous", start_url: "https://shop.example", success_criteria: [{ id: "fast", description: "It is fast", ...fields }] });

describe("a field a check does not have", () => {
  it("is an error that names the file, the step, the field and the fields there are, nearest first", () => {
    const { error } = step({ type: "assert_dom", selector: ".price", expect: { count: 10 } });
    expect(error).toMatch(/^Invalid scenario shop\.yaml:\n {2}- step "prices": `expect` is not a field of assert_dom\. Its fields, nearest first: expected, selector, /);
  });

  it("is an error inside `expected` too", () => {
    const { error } = step({ type: "assert_dom", selector: ".price", expected: { contains: "USD" } });
    expect(error).toContain('step "prices": `expected.contains` is not a field of assert_dom. Its fields, nearest first: expected.text_contains, expected.');
  });

  it.each([
    ["assert_visual", { instruction: "Rate it", critical_reveiw: true }, "critical_reveiw", "critical_review"],
    ["assert_a11y", { max_violation: 3 }, "max_violation", "max_violations"],
    ["check_email", { subject_contains: "Welcome" }, "subject_contains", "expected_subject_contains"],
  ])("is an error on %s", (type, fields, wrong, nearest) => {
    expect(step({ type, ...fields }).error).toContain(`\`${wrong}\` is not a field of ${type}. Its fields, nearest first: ${nearest}, `);
  });

  it("a `timeout` the step does not read is a warning", () => {
    expect(step({ type: "assert_visual", instruction: "Rate it", timeout: 5000 })).toEqual({ error: "", warnings: ['shop.yaml: step "prices": `timeout` has no effect on assert_visual.'] });
    expect(step({ type: "check_email", timeout: 5000 }).warnings).toEqual(['shop.yaml: step "prices": `timeout` has no effect on check_email. Use `wait_seconds`.']);
    for (const read of [{ type: "assert_dom", selector: "h1" }, { type: "wait_for", text: "Hi" }, { type: "visit", url: "https://shop.example" }, { type: "custom", handler: "./own.js" }]) {
      expect(step({ ...read, timeout: 5000 }).warnings).toEqual([]);
    }
  });

  it("is listed with the other problems of the file", () => {
    const { error } = load({ goal: 3, steps: [{ type: "assert_dom", selector: "h1", expect: {} }] });
    expect(error).toContain("goal: ");
    expect(error).toContain("steps.0.id: ");
    expect(error).toContain("steps.0: `expect` is not a field of assert_dom.");
  });

  it("lets every field there is through", () => {
    expect(step({ type: "assert_dom", selector: "h1", description: "The title", critical: true, retry: 1, expected: { visible: true, text_contains: "a", count: 1 } })).toEqual({ error: "", warnings: [] });
  });
});

describe("a field another step does not have", () => {
  it("is a warning when it belongs to a check or is nearly a field of the step", () => {
    const { error, warnings } = load({
      steps: [
        { id: "buy", type: "act", instruction: "Click Buy", expected: { visible: true } },
        { id: "open", type: "visit", url: "https://shop.example", critcal: true },
      ],
    });
    expect(error).toBe("");
    expect(warnings).toEqual([
      'shop.yaml: step "buy": `expected` is not a field of act and is ignored.',
      'shop.yaml: step "open": `critcal` is not a field of visit and is ignored. Did you mean `critical`?',
    ]);
  });

  it("is dropped as before when it is a note", () => {
    expect(step({ type: "visit", url: "https://shop.example", owner: "web team" })).toEqual({ error: "", warnings: [] });
  });

  it("is a warning on wait_for, which waits for one thing only", () => {
    expect(step({ type: "wait_for", ms: 10, visible: true }).warnings).toEqual(['shop.yaml: step "prices": `visible` is not a field of wait_for and is ignored.']);
    expect(step({ type: "wait_for", selector: "h1", text: "Prices" }).warnings).toEqual([
      'shop.yaml: step "prices": wait_for waits for `selector` only; `text` is ignored. Use a second wait_for step for it.',
    ]);
  });
});

describe("a success criterion that is always met", () => {
  it.each([
    ["network", {}, "url_pattern, method, status_range, max_duration_ms"],
    ["performance", { expected: {} }, "lcp_max_ms, cls_max, "],
    ["error", { expected: { ignore_patterns: ["ads"] } }, "console_error_max, console_warning_max, pageerror_max, request_failure_max"],
    ["interaction", { expected: { must_change: false } }, "must_change, url_must_change, "],
  ])("is an error for %s, and names what it can expect", (verification, fields, names) => {
    const { error } = criterion({ verification, ...fields });
    expect(error).toContain(`success criterion "fast": a \`${verification}\` criterion needs at least one of these in \`expected\`, or it is always met: ${names}`);
  });

  it("is an error when its limit is misspelled", () => {
    const { error } = criterion({ verification: "performance", expected: { lcp_max: 2500 } });
    expect(error).toContain('success criterion "fast": `expected.lcp_max` is not a field of a success criterion. Its fields, nearest first: expected.lcp_max_ms, ');
  });

  it.each([
    ["network", { url_pattern: "/api" }],
    ["performance", { cls_max: 0 }],
    ["error", { console_error_max: 0 }],
    ["interaction", { must_change: true }],
    ["dom", undefined],
  ])("loads with an expectation: %s", (verification, expected) => {
    expect(criterion({ verification, selector: "h1", expected }).error).toBe("");
  });
});

it("the scenarios that come with the package load without a warning", () => {
  const folder = path.resolve(import.meta.dirname, "../scenarios");
  const files = fs.readdirSync(folder).filter((f) => f.endsWith(".yaml"));
  const warnings: string[] = [];
  for (const file of files) loadScenarioFile(path.join(folder, file), (text) => warnings.push(text));
  expect(files.length).toBeGreaterThan(4);
  expect(warnings).toEqual([]);
});
