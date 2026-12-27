/**
 * Whether an autonomous run counts a goal as reached: what is asked of the
 * page, and that anything unclear counts as not reached.
 */
import type { Page } from "playwright";
import { beforeEach, describe, expect, it, vi } from "vitest";

const callVision = vi.hoisted(() => vi.fn());
vi.mock("../src/core/llm.js", async (original) => ({
  ...(await original<typeof import("../src/core/llm.js")>()),
  callVision,
}));

import {
  checkDomCriterion,
  checkErrorCriterion,
  checkExtractCriterion,
  checkInteractionCriterion,
  checkPerformanceCriterion,
  checkVisualCriterion,
} from "../src/agent/convergence.js";
import type { SuccessCriterion } from "../src/core/types.js";

/** A page with one kind of element on it, or none. */
function page(element: { count?: number; visible?: boolean; text?: string | null; gone?: boolean } = {}, body = ""): Page {
  const { count = 1, visible = true, text = "", gone = false } = element;
  const answer = async <T>(value: T): Promise<T> => {
    if (gone) throw new Error("Target page has been closed");
    return value;
  };
  return {
    locator: () => ({
      count: () => answer(count),
      first: () => ({ isVisible: () => answer(visible), textContent: () => answer(text) }),
    }),
    evaluate: () => answer(body),
  } as unknown as Page;
}

const criterion = (over: object) => ({ id: "c", description: "The order is confirmed", ...over }) as SuccessCriterion;

describe("a criterion about an element", () => {
  const dom = (expected?: object, selector = "#done") => criterion({ verification: "dom", selector, expected });

  it.each([
    ["it is there, nothing more asked", undefined, {}, true],
    ["it is not there", undefined, { count: 0 }, false],
    ["it must be visible and is", { visible: true }, {}, true],
    ["it must be visible and is hidden", { visible: true }, { visible: false }, false],
    ["it must be gone and is", { visible: false }, { visible: false }, true],
    ["it must be gone and is still there", { visible: false }, {}, false],
    ["it has the text", { text_contains: "Thank you" }, { text: "Thank you, Ann" }, true],
    ["it has another text", { text_contains: "Thank you" }, { text: "Try again" }, false],
    ["it has no text at all", { text_contains: "Thank you" }, { text: null }, false],
    ["it has the text but is hidden", { visible: true, text_contains: "Thank you" }, { visible: false, text: "Thank you" }, false],
    ["the page is gone", undefined, { gone: true }, false],
    ["the page is gone and the element had to be visible", { visible: true }, { gone: true }, false],
    ["the element had to be gone, and the page could not be asked", { visible: false }, { gone: true }, false],
  ])("%s", async (_name, expected, element, met) => {
    expect(await checkDomCriterion(dom(expected), page(element))).toBe(met);
  });

  it("is not reached without a selector", async () => {
    expect(await checkDomCriterion(criterion({ verification: "dom" }), page())).toBe(false);
  });
});

describe("a criterion about the page's text", () => {
  const extract = (over: object) => criterion({ verification: "extract", extract_instruction: "the order number", ...over });

  it.each([
    ["the text matches", { expected_pattern: "Order #\\d+" }, true],
    ["the text does not match", { expected_pattern: "Refund #\\d+" }, false],
    ["no pattern was given", {}, false],
    ["the pattern is not a valid one", { expected_pattern: "(" }, false],
    ["nothing was said to look for", { expected_pattern: "Order", extract_instruction: "" }, false],
  ])("%s", async (_name, over, met) => {
    expect(await checkExtractCriterion(extract(over), page({}, "Order #1234 confirmed"))).toBe(met);
  });
});

describe("a criterion a model judges from the screenshot", () => {
  const visual = criterion({ verification: "visual" });
  const reply = (text: string, more: object = {}) =>
    callVision.mockResolvedValue({ text, inputTokens: 1, outputTokens: 1, costUsd: 0.02, ...more });
  beforeEach(() => void callVision.mockReset());

  it.each([
    ["yes", '{"met": true}', true],
    ["yes, with words around it", 'Sure: {"met": true}. Anything else?', true],
    ["no", '{"met": false, "reason": "a spinner"}', false],
    ["the word true, not the value", '{"met": "true"}', false],
    ["no JSON at all", "I think so", false],
    ["broken JSON", '{"met": true,}', false],
  ])("the model answers %s", async (_name, text, met) => {
    reply(text);
    const cost = { value: 0.1 };
    expect(await checkVisualCriterion(visual, "aGk=", "m", cost)).toBe(met);
    expect(cost.value).toBeCloseTo(0.12);
  });

  it("counts what a call cost that gave no answer", async () => {
    reply("", { noAnswer: "The model refused." });
    const cost = { value: 0 };
    expect(await checkVisualCriterion(visual, "aGk=", "m", cost)).toBe(false);
    expect(cost.value).toBeCloseTo(0.02);
  });

  it("is not reached when the model cannot be asked", async () => {
    callVision.mockRejectedValue(new Error("no key"));
    expect(await checkVisualCriterion(visual, "aGk=", "m", { value: 0 })).toBe(false);
  });
});

it("each check answers only for its own kind of criterion", async () => {
  const other = criterion({ verification: "manual", selector: "#done", extract_instruction: "x", expected_pattern: "." });
  const never = new Proxy({}, { get: () => () => { throw new Error("must not be asked"); } });
  expect(await checkDomCriterion(other, page())).toBe(false);
  expect(await checkExtractCriterion(other, page({}, "text"))).toBe(false);
  expect(await checkVisualCriterion(other, "", "m", { value: 0 })).toBe(false);
  expect(await checkPerformanceCriterion(other, never as never)).toBe(false);
  expect(checkErrorCriterion(other, never as never)).toBe(false);
  expect(await checkInteractionCriterion(other, never as never, never as never)).toBe(false);
});
