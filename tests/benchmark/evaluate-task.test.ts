/** How a benchmark task is scored from its checks: all of them must pass, and a check that cannot run does not. */
import type { Page } from "playwright";
import { describe, expect, it } from "vitest";

import { evaluateTask } from "../../src/benchmark/evaluator.js";
import type { BenchmarkTask } from "../../src/benchmark/task.js";

const URL = "https://shop.example/orders/";

/** The page the agent ended on, with the text of the elements a check may look for. */
function pageWith(elements: Record<string, string | null>, broken = false): Page {
  return {
    url: () => `${URL}42`,
    locator: (selector: string) => ({
      count: async () => {
        if (broken) throw new Error("page crashed");
        return selector in elements ? 1 : 0;
      },
      first: () => ({ textContent: async () => elements[selector] }),
    }),
  } as unknown as Page;
}

function run(spec: object, page = pageWith({}), answer?: string) {
  return evaluateTask({ eval: spec } as unknown as BenchmarkTask, { final_url: `${URL}42?ref=mail`, answer, page });
}

describe("evaluateTask", () => {
  it("passes when every check does", async () => {
    const got = await run(
      {
        eval_types: ["string_match", "url_match", "exact_match", "program_html"],
        reference_answers: { exact_match: "42", must_include: ["42"] },
        reference_url: `${URL}42`,
        program_html: [{ url: URL, locator: "h1", required_contents: { title: "order 42", rows: 3 } }],
      },
      pageWith({ h1: "Order 42" }),
      " 42 ",
    );
    expect(got.per_check.map((c) => [c.type, c.passed])).toEqual([
      ["string_match", true], ["url_match", true], ["exact_match", true], ["program_html", true],
    ]);
    expect(got).toMatchObject({ passed: true, score: 1 });
  });

  it("fails as a whole when one check does, and gives the share that passed", async () => {
    const got = await run(
      { eval_types: ["string_match", "url_match"], reference_answers: { must_include: ["shipped"] }, reference_url: "https://shop.example", reference_url_match: "prefix" },
      undefined,
      "Not found",
    );
    expect(got).toMatchObject({ passed: false, score: 0.5 });
    expect(got.per_check[0].detail).toBe('missing required substring: "shipped"');
  });

  it("does not pass a task that has nothing to check, or no answer", async () => {
    expect(await run({ eval_types: [] })).toMatchObject({ passed: false, score: 0 });
    const got = await run({ eval_types: ["string_match", "exact_match"], reference_answers: { exact_match: "42" } });
    expect(got).toMatchObject({ passed: false, score: 0 });
  });

  it("does not pass a check that PixelCheck cannot do", async () => {
    const got = await run({ eval_types: ["page_image_query"] });
    expect(got.per_check).toMatchObject([{ passed: false, detail: expect.stringMatching(/not implemented/) }]);
  });

  it.each([
    ["wrong end", { reference_url: "https://shop.example/cart" }, "expected https://shop.example/cart, got https://shop.example/orders/42"],
    ["wrong start", { reference_url: "https://pay.example", reference_url_match: "prefix" }, "expected prefix https://pay.example, got https://shop.example/orders/42"],
    ["nowhere in it", { reference_url: "/cart", reference_url_match: "substring" }, "expected substring /cart, got https://shop.example/orders/42"],
  ])("says how the address differs: %s", async (_name, spec, detail) => {
    expect((await run({ eval_types: ["url_match"], ...spec })).per_check).toEqual([{ type: "url_match", passed: false, detail }]);
  });

  it.each([
    ["no checks were given", undefined, pageWith({}), "no program_html checks"],
    ["the element is missing", [{ url: URL, locator: "h1" }], pageWith({}), `locator "h1" not found on ${URL}`],
    ["the element says something else", [{ url: URL, locator: "h1", required_contents: { title: "Order 7" } }], pageWith({ h1: "Order 42" }), 'required_contents.title: "Order 7" not in locator text'],
    ["the element has no text", [{ url: URL, locator: "h1", required_contents: { title: "Order 7" } }], pageWith({ h1: null }), 'required_contents.title: "Order 7" not in locator text'],
    ["the page cannot be read", [{ url: URL, locator: "h1" }], pageWith({}, true), "program_html check failed: page crashed"],
  ])("a check of the page does not pass when %s", async (_name, program_html, page, detail) => {
    const got = await run({ eval_types: ["program_html"], program_html }, page);
    expect(got.per_check).toEqual([{ type: "program_html", passed: false, detail }]);
  });
});
