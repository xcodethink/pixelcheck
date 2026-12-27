/**
 * An action whose time ran out: whether it may have taken effect, and what
 * the caller is told. The call logs are the ones Playwright 1.66 writes with
 * Chromium, for pages that stop answering at the point each case names.
 */
import { describe, expect, it } from "vitest";

import { sentBeforeClosing, sentBeforeTimeout, UnconfirmedKeyError } from "../src/core/action-timeout.js";
import { describeError, ERROR_LINE_MAX } from "../src/core/error-text.js";
import { PageNotAnsweringError } from "../src/core/page-read-limit.js";

const DIM = (s: string) => `\u001b[2m${s}\u001b[22m`;
function pw(first: string, ...log: string[]): Error {
  return new Error([first, "Call log:", ...log.map(DIM)].join("\n"));
}

const FOUND = ["  - waiting for locator('#order')", '    - locator resolved to <button id="order">Order</button>'];
const READY = [
  "    - element is visible, enabled and stable",
  "    - scrolling into view if needed",
  "    - done scrolling",
];
const COVERED_TWICE = [
  "    2 × waiting for element to be visible, enabled and stable",
  "      - element is visible, enabled and stable",
  "      - scrolling into view if needed",
  "      - done scrolling",
  "      - <div></div> intercepts pointer events",
];

const DRAGGED = [
  ...FOUND,
  "  - attempting move and down action",
  "    - element is visible and stable",
  "    - performing move and down action",
  "    - move and down action done",
  "  - waiting for locator('#there')",
  "    - locator resolved to <div id=\"there\"></div>",
];

const SENT: Array<[string, string, Error]> = [
  [
    "a click whose handler does not return",
    "click",
    pw("page.click: Timeout 1500ms exceeded.", ...FOUND, "  - attempting click action", "    - waiting for element to be visible, enabled and stable", ...READY, "    - performing click action"),
  ],
  [
    "a click that went through and started a navigation that does not end",
    "click",
    pw("page.click: Timeout 1500ms exceeded.", ...FOUND, "  - attempting click action", ...READY, "    - performing click action", "    - click action done", "    - waiting for scheduled navigations to finish"),
  ],
  [
    "a click that went through once what covered the target had gone",
    "click",
    pw("page.click: Timeout 2500ms exceeded.", ...FOUND, "  - attempting click action", ...COVERED_TWICE, "  - retrying click action", "    - waiting 500ms", ...READY, "    - performing click action"),
  ],
  [
    "a fill whose input handler does not return",
    "fill",
    pw("page.fill: Timeout 1500ms exceeded.", ...FOUND, '    - fill("v")', "  - attempting fill action", "    - waiting for element to be visible, enabled and editable"),
  ],
  [
    "a key whose handler does not return",
    "press",
    pw("locator.press: Timeout 1500ms exceeded.", ...FOUND, '  - elementHandle.press("Enter")'),
  ],
  [
    "a choice whose change handler does not return",
    "select",
    pw("page.selectOption: Timeout 1500ms exceeded.", ...FOUND, "  - attempting select option action", "    - waiting for element to be visible and enabled"),
  ],
  [
    "a drop whose handler does not return",
    "drag",
    pw("page.dragAndDrop: Timeout 1500ms exceeded.", ...DRAGGED, "  - attempting move and up action", "    - element is visible and stable", "    - performing move and up action"),
  ],
  ["an upload whose change handler does not return", "upload", pw("page.setInputFiles: Timeout 1500ms exceeded.", ...FOUND)],
];

const NOT_SENT: Array<[string, string, Error, RegExp]> = [
  [
    "no element matched",
    "click",
    pw("page.click: Timeout 1500ms exceeded.", "  - waiting for locator('#order')"),
    /^No element matches #order after 1500 ms/,
  ],
  [
    "the target stayed covered",
    "click",
    pw("page.click: Timeout 1500ms exceeded.", ...FOUND, "  - attempting click action", ...COVERED_TWICE, "    - retrying click action", "    - waiting 20ms", ...COVERED_TWICE, "    - retrying click action", "      - waiting 500ms"),
    /^Click on #order did not happen: <div><\/div> is covering it/,
  ],
  [
    "something came over the target at the moment of the click, which it then did not get",
    "click",
    pw("page.click: Timeout 1500ms exceeded.", ...FOUND, "  - attempting click action", ...READY, "    - performing click action", "    - <div></div> intercepts pointer events", "  - retrying click action", "    - waiting 100ms"),
    /^Click on #order did not happen: <div><\/div> is covering it/,
  ],
  [
    "the target stayed disabled",
    "fill",
    pw("page.fill: Timeout 1500ms exceeded.", ...FOUND, '    - fill("v")', "  - attempting fill action", "    2 × waiting for element to be visible, enabled and editable", "      - element is not enabled", "    - retrying fill action", "    - waiting 20ms"),
    /^#order is disabled/,
  ],
  [
    "the target was hidden at the last look",
    "fill",
    pw("page.fill: Timeout 1500ms exceeded.", ...FOUND, '    - fill("v")', "  - attempting fill action", "    - waiting for element to be visible, enabled and editable", "    - element is not visible"),
    /^#order is on the page but hidden/,
  ],
  [
    "the key's target did not appear",
    "press",
    pw("locator.press: Timeout 1500ms exceeded.", "  - waiting for locator('#order').first()"),
    /^No element matches #order after 1500 ms/,
  ],
  ...["did not find some options", "option being selected is not enabled"].map((why): [string, string, Error, RegExp] => [
    `a choice the list does not have: ${why}`,
    "select",
    pw("page.selectOption: Timeout 1500ms exceeded.", ...FOUND, "  - attempting select option action", "    2 × waiting for element to be visible and enabled", `      - ${why}`, "    - retrying select option action", "    - waiting for element to be visible and enabled", `    - ${why}`),
    /^Select on #order timed out after 1500 ms/,
  ]),
  [
    "the place to drop on stayed covered",
    "drag",
    pw("page.dragAndDrop: Timeout 1500ms exceeded.", ...DRAGGED, "  - attempting move and up action", "    2 × waiting for element to be visible and stable", "      - <div></div> intercepts pointer events", "    - retrying move and up action", "      - waiting 500ms"),
    /^Drag on #order did not happen: <div><\/div> is covering it/,
  ],
  [
    "the field to upload to did not appear",
    "upload",
    pw("page.setInputFiles: Timeout 1500ms exceeded.", "  - waiting for locator('#order')"),
    /^No element matches #order after 1500 ms/,
  ],
];

describe("an action whose time ran out", () => {
  it.each(SENT)("may have taken effect: %s", (_case, action, err) => {
    expect(sentBeforeTimeout(err)).toBe(true);
    const [first = "", detail] = describeError(err, { action, selector: "#order" }).split("\n");
    expect(first).toMatch(/^(Click|Fill|Press|Select|Drag|Upload) on #order did not finish within \d+ ms, and it may have taken effect\. /);
    expect(first).toMatch(/Look at the page before you repeat it/);
    expect(first).not.toMatch(/[Rr]etry/);
    expect(first.length).toBeLessThanOrEqual(ERROR_LINE_MAX);
    expect(detail).toMatch(/^Detail: \w+\.\w+: Timeout \d+ms exceeded\.$/);
  });

  it.each(NOT_SENT)("did not happen: %s", (_case, action, err, expected) => {
    expect(sentBeforeTimeout(err)).toBe(false);
    expect(describeError(err, { action, selector: "#order" })).toMatch(expected);
  });

  it("a key pressed without a target, which the page did not confirm, may have taken effect", () => {
    const err = new UnconfirmedKeyError(new PageNotAnsweringError("pressing a key", 10_000), 10_000);
    expect(sentBeforeTimeout(err)).toBe(true);
    const first = describeError(err, { action: "press" }).split("\n")[0]!;
    expect(first).toBe(
      "The key press did not finish within 10000 ms, and it may have taken effect. Look at the page before you repeat it: a second try could do it twice.",
    );
  });

  it("other errors are not such timeouts", () => {
    expect(sentBeforeTimeout(new PageNotAnsweringError("reading its title", 10_000))).toBe(false);
    expect(sentBeforeTimeout(pw("page.goto: Timeout 1500ms exceeded.", '  - navigating to "https://shop.example/", waiting until "load"'))).toBe(false);
    expect(sentBeforeTimeout(new Error("page.click: Target page, context or browser has been closed"))).toBe(false);
    expect(sentBeforeTimeout("page.click: Timeout 1500ms exceeded.")).toBe(false);
  });

  it("the words of the page in the call log do not make one", () => {
    const err = pw(
      "page.click: Timeout 1500ms exceeded.",
      "  - waiting for locator('#order')",
      "    - locator resolved to <button id=\"order\">performing click action</button>",
      "  - attempting click action",
      "    - waiting for element to be visible, enabled and stable",
      "    - element is not stable",
    );
    expect(sentBeforeTimeout(err)).toBe(false);
  });
});

describe("sentBeforeClosing", () => {
  const CLOSED = "Target page, context or browser has been closed";
  const LOOKED = "    - waiting for element to be visible, enabled and stable";

  it("is a click, or a key, that closed the tab it was sent to", () => {
    expect(sentBeforeClosing(pw(`page.click: ${CLOSED}`, ...FOUND, "  - attempting click action", LOOKED, ...READY, "    - performing click action"))).toBe(true);
    expect(sentBeforeClosing(pw(`locator.press: ${CLOSED}`, ...FOUND, '  - elementHandle.press("Enter")'))).toBe(true);
    expect(sentBeforeClosing(new Error(`keyboard.press: ${CLOSED}`))).toBe(true);
  });

  it("is not one of a tab that closed before", () => {
    expect(sentBeforeClosing(pw(`page.click: ${CLOSED}`, ...FOUND, "  - attempting click action", LOOKED))).toBe(false);
    expect(sentBeforeClosing(pw(`page.click: ${CLOSED}`, "  - waiting for locator('#order')"))).toBe(false);
    expect(sentBeforeClosing(pw("page.click: Timeout 1500ms exceeded.", ...FOUND, "  - attempting click action", ...READY, "    - performing click action"))).toBe(false);
    expect(sentBeforeClosing(new Error(`page.title: ${CLOSED}`))).toBe(false);
    expect(sentBeforeClosing("closed")).toBe(false);
  });
});
