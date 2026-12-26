/**
 * What WebKit says of a page's problems, as the console errors of a result
 * (src/core/webkit-console.ts): each problem once, with its address.
 *
 * The events below are what a real WebKit gives, in its order;
 * tests/integration/other-browsers.test.ts drives a real one.
 */
import type { Page } from "playwright";
import { expect, it } from "vitest";

import { recordConsoleErrors } from "../src/core/browser/open-page.js";
import { consoleErrorCount, failedAddressOf } from "../src/core/console-errors.js";

const PAGE = "http://127.0.0.1:47831";
const OTHER = "http://127.0.0.1:47832";
const NOT_ALLOWED = `Origin ${PAGE} is not allowed by Access-Control-Allow-Origin. Status code: 200`;

function webkitPage() {
  const handlers = new Map<string, Array<(arg: unknown) => void>>();
  const page = {
    on(event: string, cb: (arg: unknown) => void) {
      handlers.set(event, [...(handlers.get(event) ?? []), cb]);
      return page;
    },
    context: () => ({ browser: () => ({ browserType: () => ({ name: () => "webkit" }) }) }),
  } as unknown as Page;
  const fire = (event: string, arg: unknown): void => (handlers.get(event) ?? []).forEach((cb) => cb(arg));
  const says = (text: string, url = ""): void => fire("console", { type: () => "error", text: () => text, location: () => ({ url }), args: () => [] });
  const main = { parentFrame: () => null };
  const inPage = { parentFrame: () => main };
  /** The page asks for `url`. Returns what lets that fail, with the message that always follows. */
  const asks = (url: string, { frame = main, opens = false }: { frame?: object; opens?: boolean } = {}) => {
    let errorText = "";
    const request = {
      url: () => url,
      frame: () => frame,
      isNavigationRequest: () => opens,
      redirectedFrom: () => null,
      failure: () => ({ errorText }),
    };
    fire("request", request);
    return (why: string): void => {
      errorText = why;
      fire("requestfailed", request);
      if (why === "cancelled") return;
      says(`Failed to load resource: ${why}`, url);
    };
  };
  const list = recordConsoleErrors(page);
  return { says, asks, inPage, list, texts: () => list.map((e) => e.text) };
}

/** A fetch that the CORS policy stops. */
function stopped({ says, asks }: ReturnType<typeof webkitPage>, url: string, why = NOT_ALLOWED): void {
  const fails = asks(url);
  says(why);
  says(`Fetch API cannot load ${url} due to access control checks.`);
  fails(why);
}

it("a request that did not connect is reported once, and says which it was", () => {
  const page = webkitPage();
  page.asks(`${OTHER}/a`)("Could not connect to the server.");
  expect(page.texts()).toEqual([`Could not connect to the server. ${OTHER}/a`]);
  expect(failedAddressOf(page.list[0]!)).toBe(`${OTHER}/a`);
});

it.each([NOT_ALLOWED, "Preflight response is not successful. Status code: 404", "Request header field x-a is not allowed by Access-Control-Allow-Headers."])(
  "a request that the CORS policy stopped is reported once, with the reason and the address: %s",
  (why) => {
    const page = webkitPage();
    stopped(page, `${OTHER}/a`, why);
    expect(page.texts()).toEqual([`${why} ${OTHER}/a`]);
    expect(consoleErrorCount(page.list)).toBe(1);
  },
);

it("each such request is reported, and the same one again is counted", () => {
  const page = webkitPage();
  stopped(page, `${OTHER}/a`);
  stopped(page, `${OTHER}/b`);
  stopped(page, `${OTHER}/a`);
  expect(page.texts()).toEqual([`${NOT_ALLOWED} ${OTHER}/a`, `${NOT_ALLOWED} ${OTHER}/b`]);
  expect(consoleErrorCount(page.list)).toBe(3);
});

it("a module script has no message of its own kind, and the next request keeps its own", () => {
  const page = webkitPage();
  const module = page.asks(`${OTHER}/m.js`);
  page.says(NOT_ALLOWED);
  module(NOT_ALLOWED);
  const script = page.asks(`${OTHER}/s.js`);
  page.says(NOT_ALLOWED);
  page.says("Cross-origin script load denied by Cross-Origin Resource Sharing policy.");
  script(NOT_ALLOWED);
  expect(page.texts()).toEqual([`${NOT_ALLOWED} ${OTHER}/m.js`, `${NOT_ALLOWED} ${OTHER}/s.js`]);
});

it("a beacon that did not arrive is reported once", () => {
  const page = webkitPage();
  const beacon = page.asks(`${OTHER}/b`);
  page.says(`Beacon API cannot load ${OTHER}/b. Could not connect to the server.`);
  beacon("Could not connect to the server.");
  expect(page.list).toHaveLength(1);
  expect(consoleErrorCount(page.list)).toBe(1);
});

it("a message that no failed request follows is kept", () => {
  const page = webkitPage();
  page.says(NOT_ALLOWED);
  page.says("Something cannot load x due to access control checks.");
  page.says("Another cannot load y due to access control checks.");
  page.says(`Not allowed to use restricted network port 9: ${PAGE}/x`, `${PAGE}/`);
  expect(page.texts()).toEqual([
    NOT_ALLOWED,
    "Another cannot load y due to access control checks.",
    `Not allowed to use restricted network port 9: ${PAGE}/x`,
  ]);
});

it("requests that are cancelled because the page is left are none of its problems", () => {
  // It cancels them first, and then says where the page goes.
  const page = webkitPage();
  const [picture, data] = [page.asks(`${PAGE}/slow.png`), page.asks(`${PAGE}/slow.json`, { frame: page.inPage })];
  picture("cancelled");
  data("cancelled");
  page.asks(`${PAGE}/final`, { opens: true });
  expect(page.texts()).toEqual([]);
  expect(consoleErrorCount(page.list)).toBe(0);
  // The next page has the same address cancelled, and stays.
  page.asks(`${PAGE}/slow.png`)("cancelled");
  expect(page.texts()).toEqual([`cancelled ${PAGE}/slow.png`]);
  expect(consoleErrorCount(page.list)).toBe(1);
});

it("a request that the page cancels is reported, also when it is left later or only a frame in it is", async () => {
  const page = webkitPage();
  page.asks(`${PAGE}/a`)("cancelled");
  page.asks(`${PAGE}/frame`, { frame: page.inPage, opens: true });
  await new Promise((r) => setTimeout(r, 300));
  page.asks(`${PAGE}/final`, { opens: true });
  expect(page.texts()).toEqual([`cancelled ${PAGE}/a`]);
});
