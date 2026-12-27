/**
 * What Firefox says of a page's problems, as the console errors of a result
 * (src/core/firefox-console.ts): each problem once, in the words Chromium
 * would use where Firefox has none, and without Firefox's own wrapping.
 *
 * The events below are what a real Firefox gives, in its order;
 * tests/integration/other-browsers.test.ts drives a real one.
 */
import type { Page } from "playwright";
import { describe, expect, it, vi } from "vitest";

import { recordConsoleErrors } from "../src/core/browser/open-page.js";
import { consoleErrorCount } from "../src/core/console-errors.js";
import { PROXY_CHALLENGE } from "../src/core/net-guard/challenge.js";

type Handler = (arg: unknown) => void;

const PAGE = "http://127.0.0.1:47831";
const OTHER = "http://127.0.0.1:47832";

function firefoxPage() {
  const handlers = new Map<string, Handler[]>();
  const page = {
    on(event: string, cb: Handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), cb]);
      return page;
    },
    context: () => ({ browser: () => ({ browserType: () => ({ name: () => "firefox" }) }) }),
  } as unknown as Page;
  const fire = (event: string, arg: unknown): void => (handlers.get(event) ?? []).forEach((cb) => cb(arg));
  const main = { parentFrame: () => null };
  const send = (url: string, opts: { navigation?: boolean } = {}) => {
    let errorText = "";
    const request = {
      url: () => url,
      frame: () => main,
      isNavigationRequest: () => opts.navigation ?? false,
      redirectedFrom: () => null,
      failure: () => ({ errorText }),
    };
    fire("request", request);
    return {
      answers: (status: number, statusText: string, headers: Record<string, string> = {}) =>
        fire("response", { status: () => status, statusText: () => statusText, headers: () => headers, request: () => request, url: () => url }),
      ends: () => fire("requestfinished", request),
      fails: (text: string) => {
        errorText = text;
        fire("requestfailed", request);
      },
    };
  };
  /** One of Firefox's own messages; the page's file is left out when it has none. */
  const says = (text: string, file?: string): void =>
    fire("console", {
      type: () => "error",
      text: () => `[JavaScript Error: "${text}"${file ? ` {file: "${file}" line: 1}` : ""}]`,
      location: () => ({ url: file ?? "" }),
      args: () => [],
    });
  const list = recordConsoleErrors(page);
  const texts = (): string[] => list.map((e) => e.text);
  return { fire, send, says, list, texts };
}

const blocked = (url: string, reason: string, status = "(null)"): string =>
  `Cross-Origin Request Blocked: The Same Origin Policy disallows reading the remote resource at ${url}. (Reason: ${reason}). Status code: ${status}.`;

describe("a request that answers an error status", () => {
  it("is reported, though Firefox has no message for it", () => {
    const { send, list } = firefoxPage();
    const image = send(`${PAGE}/missing.png`);
    image.answers(404, "Not Found");
    image.ends();
    expect(list).toEqual([
      expect.objectContaining({
        type: "console",
        text: "Failed to load resource: the server responded with a status of 404 (Not Found)",
        location: `${PAGE}/missing.png`,
      }),
    ]);
  });

  it("is reported once when Firefox then says more about it", () => {
    const { send, says, list } = firefoxPage();
    const module = send(`${PAGE}/missing.js`);
    module.answers(404, "Not Found");
    module.fails("NS_ERROR_CORRUPTED_CONTENT");
    says(`Loading module from “${PAGE}/missing.js” was blocked because of a disallowed MIME type (“”).`, `${PAGE}/`);
    const font = send(`${PAGE}/missing.woff2`);
    font.answers(404, "Not Found");
    font.ends();
    says(`downloadable font: download failed (font-family: "x" style:normal weight:400 width:100 src index:0): status=2147746065 source: ${PAGE}/missing.woff2`);
    const data = send(`${PAGE}/500`);
    data.answers(500, "Internal Server Error");
    data.ends();
    says(`XML Parsing Error: syntax error\nLocation: ${PAGE}/500\nLine Number 1, Column 1:`, `${PAGE}/500`);
    expect(list.map((e) => e.location)).toEqual([`${PAGE}/missing.js`, `${PAGE}/missing.woff2`, `${PAGE}/500`]);
    expect(consoleErrorCount(list)).toBe(3);
  });

  it("is not reported for the network guard asking Firefox for its login, before the request is sent again", () => {
    const { send, texts } = firefoxPage();
    const first = send(`${PAGE}/`, { navigation: true });
    first.answers(407, "Proxy Authentication Required", { "proxy-authenticate": PROXY_CHALLENGE });
    first.ends();
    send(`${PAGE}/`, { navigation: true }).answers(200, "OK");
    expect(texts()).toEqual([]);
    // A site's own.
    send(`${PAGE}/odd`).answers(407, "Proxy Authentication Required");
    expect(texts()).toEqual([expect.stringContaining("status of 407")]);
  });

  it("is reported each time", () => {
    const { send, list } = firefoxPage();
    for (let i = 0; i < 2; i++) {
      const again = send(`${PAGE}/missing.json`);
      again.answers(404, "Not Found");
      again.ends();
    }
    expect(list).toHaveLength(1);
    expect(consoleErrorCount(list)).toBe(2);
  });
});

describe("a request that fails", () => {
  it("is reported once: the message about the CORS policy that follows is about the same", () => {
    const { send, says, texts } = firefoxPage();
    send(`${OTHER}/es`).fails("NS_ERROR_CONNECTION_REFUSED");
    says(blocked(`${OTHER}/es`, "CORS request did not succeed"));
    says(`Firefox can’t establish a connection to the server at ${OTHER}/es.`, `${PAGE}/`);
    expect(texts()).toEqual([`NS_ERROR_CONNECTION_REFUSED ${OTHER}/es`]);
  });

  it("because of the CORS policy is explained by Firefox's message", () => {
    const { send, says, texts, list } = firefoxPage();
    const reason = blocked(`${OTHER}/pre`, "CORS header ‘Access-Control-Allow-Origin’ missing", "200");
    send(`${OTHER}/pre`).fails("NS_ERROR_DOM_BAD_URI");
    says(reason);
    says(blocked(`${OTHER}/pre`, "CORS request did not succeed"));
    expect(texts()).toEqual([reason]);
    expect(consoleErrorCount(list)).toBe(1);
  });

  it("is reported by the message alone when Firefox gives nothing else", () => {
    const { send, says, texts, list } = firefoxPage();
    const cors = blocked(`${OTHER}/cors`, "CORS header ‘Access-Control-Allow-Origin’ missing", "200");
    const socket = "Firefox can’t establish a connection to the server at ws://127.0.0.1:9/ws.";
    send(`${OTHER}/cors`).ends();
    says(cors);
    says(cors);
    says(socket, `${PAGE}/ws.html`);
    expect(texts()).toEqual([cors, socket]);
    expect(list[1]!.location).toBe(`${PAGE}/ws.html`);
    expect(consoleErrorCount(list)).toBe(3);
  });

  it("is not reported when it belonged to a page the tab has left", async () => {
    const { send, texts } = firefoxPage();
    const slow = send(`${PAGE}/slow`);
    const stopped = send(`${PAGE}/stopped`);
    stopped.fails("NS_BINDING_ABORTED");
    // Within a second of it, the navigation would be why.
    await new Promise((r) => setTimeout(r, 1_050));
    send(`${PAGE}/next`, { navigation: true });
    slow.fails("NS_BINDING_ABORTED");
    expect(texts()).toEqual([`NS_BINDING_ABORTED ${PAGE}/stopped`]);
  });
});

it("a message about the icon Firefox asks for by itself is not the page's", () => {
  const { says, texts } = firefoxPage();
  says(
    `Content-Security-Policy: The page’s settings blocked the loading of a resource (img-src) at ${PAGE}/favicon.ico because it violates the following directive: “img-src http://none”`,
    "resource:///modules/FaviconLoader.sys.mjs",
  );
  says(`Content-Security-Policy: The page’s settings blocked the loading of a resource (img-src) at ${PAGE}/a.png because it violates the following directive: “img-src http://none”`, `${PAGE}/`);
  expect(texts()).toEqual([expect.stringContaining("/a.png because")]);
});

describe("an object the page logs", () => {
  /** `console.error(...)` with arguments Firefox names only by their kind. */
  const logged = (text: string, read: () => Promise<string>, url = `${PAGE}/`) => ({
    type: () => "error",
    text: () => text,
    location: () => ({ url }),
    args: () => [{ evaluate: vi.fn(read) }],
  });

  it("is read from the page, and counts from the moment it was logged", async () => {
    const { fire, texts, list } = firefoxPage();
    fire("console", logged("JSHandle@object", async () => "TypeError: typed\nf@app.js:1:2"));
    expect(consoleErrorCount(list)).toBe(1);
    await vi.waitFor(() => expect(texts()).toEqual(["TypeError: typed\nf@app.js:1:2"]));
  });

  it("is not taken for another one logged at the same place, but for the same one again", async () => {
    const { fire, texts, list } = firefoxPage();
    for (const said of ["Error: one", "Error: two", "Error: one"]) fire("console", logged("saving failed JSHandle@object", async () => said));
    expect(list).toHaveLength(3);
    await vi.waitFor(() => expect(texts()).toEqual(["Error: one", "Error: two"]));
    expect(consoleErrorCount(list)).toBe(3);
  });

  it("keeps what Firefox said when the page no longer answers", async () => {
    const { fire, texts } = firefoxPage();
    const gone = logged("JSHandle@object", async () => {
      throw new Error("Execution context was destroyed");
    });
    fire("console", gone);
    await new Promise((r) => setTimeout(r, 5));
    expect(texts()).toEqual(["JSHandle@object"]);
  });

  it("is not read thousands of times when the page logs it in a loop", async () => {
    const { fire, list } = firefoxPage();
    let reads = 0;
    for (let i = 0; i < 2_000; i++) {
      fire(
        "console",
        logged("JSHandle@object", async () => {
          reads++;
          return "Error: again";
        }),
      );
      if (i % 50 === 0) await new Promise((r) => setTimeout(r, 0));
    }
    await new Promise((r) => setTimeout(r, 5));
    expect(consoleErrorCount(list)).toBe(2_000);
    expect(reads).toBeLessThanOrEqual(200);
    expect(list.length).toBeLessThanOrEqual(2);
  });
});

describe("a request that is cancelled", () => {
  // A busy machine takes its time to say so.
  it.each([0, 600])("is none of the page's problems when the page is left, which Firefox reports %i ms after it", async (later) => {
    const { send, list, texts } = firefoxPage();
    send(`${PAGE}/slow.json`).fails("NS_BINDING_ABORTED");
    if (later > 0) await new Promise((r) => setTimeout(r, later));
    send(`${PAGE}/next`, { navigation: true });
    expect(texts()).toEqual([]);
    expect(consoleErrorCount(list)).toBe(0);
    send(`${PAGE}/slow.json`).fails("NS_BINDING_ABORTED");
    expect(texts()).toEqual([`NS_BINDING_ABORTED ${PAGE}/slow.json`]);
  });
});
