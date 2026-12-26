/**
 * Text from a page goes through these functions on its way to a report, a
 * log or a model. A page chooses that text, so none of them may take time
 * that grows with the square of its length.
 */
import { afterEach, describe, expect, it } from "vitest";

import { textForModel } from "../src/core/model-text.js";
import { _resetInterpolatedEnvKeysForTests, fillStartUrl } from "../src/core/scenario.js";
import type { Scenario } from "../src/core/types.js";
import { redactText } from "../src/core/url-redaction.js";
import { markPageText } from "../src/mcp/page-text.js";

const LENGTH = 300_000;
/** Far above what a linear pass needs, far below what a quadratic one takes. */
const LIMIT_MS = 5_000;

const HOSTILE: Record<string, string> = {
  "one long word": "a".repeat(LENGTH),
  "hyphenated words": "a-".repeat(LENGTH / 2),
  "an address that ends in punctuation, almost": `https://site.test/${"!".repeat(LENGTH)}x`,
  "many at signs": `https://${"@".repeat(LENGTH)}`,
  "many slashes": `https://site.test${"/".repeat(LENGTH)}`,
  "many parameters": `https://site.test/?${"a&".repeat(LENGTH / 2)}`,
};

function timed(run: () => void): number {
  const start = performance.now();
  run();
  return performance.now() - start;
}

describe("long text from a page", () => {
  afterEach(() => {
    delete process.env.PC_TEST_SPEED;
    _resetInterpolatedEnvKeysForTests();
  });

  it.each(Object.entries(HOSTILE))("is redacted in linear time: %s", (_name, text) => {
    expect(timed(() => redactText(text))).toBeLessThan(LIMIT_MS);
  });

  it.each(Object.entries(HOSTILE))("is made ready for a model in linear time: %s", (_name, text) => {
    process.env.PC_TEST_SPEED = "a value that was filled in";
    fillStartUrl({ mode: "autonomous", start_url: "https://site.test/${env.PC_TEST_SPEED}" } as Scenario);
    expect(timed(() => textForModel(text))).toBeLessThan(LIMIT_MS);
  });

  it.each(Object.entries(HOSTILE))("is marked as page text in linear time: %s", (_name, text) => {
    const entry = { type: "pageerror", text, location: `Error\n    at ${text}` };
    expect(timed(() => markPageText({ url_final: "https://site.test/", console: { errors: [entry] } }))).toBeLessThan(LIMIT_MS);
  });
});

describe("addresses with a long scheme", () => {
  it("still lose their credentials", () => {
    const scheme = `com.vendor.apps.${"1234567890".repeat(2)}-${"abcdefgh".repeat(4)}`;
    expect(redactText(`opened ${scheme}://signin?access_token=s3cr3t-value-91 now`)).not.toContain("s3cr3t-value-91");
  });
});
