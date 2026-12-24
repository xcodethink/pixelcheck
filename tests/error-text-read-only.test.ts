/**
 * A field Playwright cannot type into because it is read-only is described
 * as read-only. The call logs are the ones Chromium produced for `fill` on
 * `<input readonly>` and on a textbox with `aria-readonly="true"`. The
 * description used to tell the caller to target an input instead, though
 * the target was one.
 */
import { describe, expect, it } from "vitest";

import { describeError } from "../src/core/error-text.js";

const DIM = (s: string) => `\u001b[2m${s}\u001b[22m`;

function fillTimeout(selector: string, resolved: string): Error {
  return new Error(
    [
      "page.fill: Timeout 1500ms exceeded.",
      "Call log:",
      ...[
        `  - waiting for locator('${selector}')`,
        `    - locator resolved to ${resolved}`,
        '    - fill("y")',
        "  - attempting fill action",
        "    2 × waiting for element to be visible, enabled and editable",
        "      - element is not editable",
      ].map(DIM),
    ].join("\n"),
  );
}

describe("describeError on a read-only field", () => {
  it("says an input with readonly is read-only", () => {
    const first = describeError(fillTimeout("#ro", '<input id="ro" readonly value="x"/>'), {
      action: "fill",
      selector: "#ro",
    }).split("\n")[0]!;
    expect(first).toMatch(/^#ro is read-only, so it cannot be typed into\./);
    expect(first).not.toMatch(/Target an input/);
  });

  it("says a textbox with aria-readonly is read-only", () => {
    const first = describeError(
      fillTimeout("#d", '<div id="d" role="textbox" aria-readonly="true">t</div>'),
      { action: "fill", selector: "#d" },
    ).split("\n")[0]!;
    expect(first).toMatch(/^#d is read-only/);
  });

  it("keeps the timeout in the detail line", () => {
    const text = describeError(fillTimeout("#ro", '<input id="ro" readonly value="x"/>'), {
      action: "fill",
      selector: "#ro",
    });
    expect(text).toMatch(/\nDetail: page\.fill: Timeout 1500ms exceeded\./);
  });
});
