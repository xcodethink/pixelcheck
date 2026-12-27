/**
 * describeError on the messages Playwright really produces (captured from
 * Chromium, Firefox and WebKit, colour codes included): the first line says what happened,
 * whether retrying can help and what to do next, in at most 200
 * characters, and the call log and install banner are gone.
 */
import { describe, it, expect } from "vitest";

import { notInstalled } from "../src/core/browser/other-browsers.js";
import { clipFirstLine, describeError, ERROR_LINE_MAX } from "../src/core/error-text.js";
import { APIError } from "@anthropic-ai/sdk";

const DIM = (s: string) => `\u001b[2m${s}\u001b[22m`;

/** Playwright's layout: first line, "Call log:", dimmed log lines. */
function pw(first: string, ...log: string[]): Error {
  return new Error([first, "Call log:", ...log.map(DIM)].join("\n"));
}

const BANNER = [
  "╔════════════════════════════════════════════════════════════╗",
  "║ Looks like Playwright was just installed or updated.       ║",
  "║ Please run the following command to download new browsers: ║",
  "║                                                            ║",
  "║     npx playwright install                                 ║",
  "╚════════════════════════════════════════════════════════════╝",
].join("\n");

const OVERLAY_LOG = [
  "  - waiting for locator('#go')",
  '    - locator resolved to <button id="go">Go</button>',
  "  - attempting click action",
  "    2 × waiting for element to be visible, enabled and stable",
  "      - element is visible, enabled and stable",
  "      - scrolling into view if needed",
  "      - done scrolling",
  '      - <div class="overlay">Cookie banner</div> intercepts pointer events',
  "    - retrying click action",
];

/** Every description must meet these, whatever the error. */
function expectWellFormed(text: string): string {
  const [first = ""] = text.split("\n");
  expect(first.length).toBeGreaterThan(0);
  expect(first.length).toBeLessThanOrEqual(ERROR_LINE_MAX);
  expect(text).not.toMatch(/\u001b\[/);
  expect(text).not.toMatch(/Call log:/);
  expect(text).not.toMatch(/npx playwright install/);
  return first;
}

describe("describeError: actions on elements", () => {
  it("names what covers the element and says to dismiss it (the overlay case)", () => {
    // The real overlay error repeats its retry block many times; repeat it to size.
    const log = [...OVERLAY_LOG, ...Array(20).fill(OVERLAY_LOG.slice(3)).flat()];
    const raw = pw("page.click: Timeout 1500ms exceeded.", ...log);
    expect(raw.message.length).toBeGreaterThan(3000);
    const text = describeError(raw, { action: "click", selector: "#go" });
    const first = expectWellFormed(text);
    expect(first).toBe(
      'Click on #go did not happen: <div class="overlay">Cookie banner</div> is covering it. Dismiss that first (its close or accept button, or Escape), then retry.',
    );
    expect(text.split("\n")[1]).toBe("Detail: page.click: Timeout 1500ms exceeded.");
    expect(text.length).toBeLessThan(300);
  });

  it("takes the selector from the call log when the caller did not pass one", () => {
    const first = expectWellFormed(describeError(pw("page.click: Timeout 1500ms exceeded.", ...OVERLAY_LOG)));
    expect(first).toMatch(/^Click on locator\('#go'\) did not happen/);
  });

  it("says no element matches when the locator never resolved", () => {
    const first = expectWellFormed(
      describeError(pw("page.click: Timeout 1000ms exceeded.", "  - waiting for locator('#nope')"), {
        action: "click",
        selector: "#nope",
      }),
    );
    expect(first).toMatch(/^No element matches #nope after 1000 ms\. Check the selector against dom\.summary/);
  });

  it("says a hidden element is hidden", () => {
    const first = expectWellFormed(
      describeError(
        pw(
          "page.click: Timeout 1000ms exceeded.",
          "  - waiting for locator('#hid')",
          '    - locator resolved to <a id="hid">h</a>',
          "      - element is not visible",
        ),
        { action: "click", selector: "#hid" },
      ),
    );
    expect(first).toMatch(/^#hid is on the page but hidden\./);
  });

  it("says a disabled element is disabled", () => {
    const first = expectWellFormed(
      describeError(
        pw(
          "page.fill: Timeout 1000ms exceeded.",
          "  - waiting for locator('#off')",
          '    - locator resolved to <button id="off" disabled>off</button>',
          "      - element is not enabled",
        ),
        { action: "fill", selector: "#off" },
      ),
    );
    expect(first).toMatch(/^#off is disabled\./);
  });

  it("says an ambiguous selector matches several elements", () => {
    const raw = new Error(
      [
        "locator.click: Error: strict mode violation: locator('.x') resolved to 2 elements:",
        "    1) <li class=\"x\">1</li> aka getByText('1')",
        "    2) <li class=\"x\">2</li> aka getByText('2')",
        "",
        "Call log:",
        DIM("  - waiting for locator('.x')"),
      ].join("\n"),
    );
    const first = expectWellFormed(describeError(raw));
    expect(first).toMatch(/^locator\('\.x'\) matches 2 elements, so the action is ambiguous\./);
  });
});

describe("describeError: opening a page", () => {
  it.each([
    ["NAME_NOT_RESOLVED", "https://nope.invalid/", /the host name does not resolve\. Retrying will not help/],
    ["CONNECTION_REFUSED", "http://127.0.0.1:4999/", /nothing accepted the connection\. Start the server or check the port/],
    ["UNSAFE_PORT", "http://127.0.0.1:9/", /refuses to open that port/],
    ["CERT_AUTHORITY_INVALID", "https://self-signed.example/", /certificate is not trusted/],
    ["INTERNET_DISCONNECTED", "https://example.com/", /network is not reachable\. Retry when the machine is online/],
    ["BLOCKED_BY_CLIENT", "https://example.com/", /could not load it \(net::ERR_BLOCKED_BY_CLIENT\)\. Retry once/],
  ])("net::ERR_%s", (code, url, expected) => {
    const raw = pw(`page.goto: net::ERR_${code} at ${url}`, `  - navigating to "${url}", waiting until "load"`);
    const first = expectWellFormed(describeError(raw, { url }));
    expect(first.startsWith(`Could not open ${url}: `)).toBe(true);
    expect(first).toMatch(expected);
  });

  it.each(["HTTP2_PROTOCOL_ERROR", "HTTP_1_1_REQUIRED", "QUIC_PROTOCOL_ERROR"])(
    "keeps the whole code and the address when the code has digits: net::ERR_%s",
    (code) => {
      const url = "https://example.com/app";
      // No `url` in the context: the address must come from the message.
      const first = expectWellFormed(describeError(pw(`page.goto: net::ERR_${code} at ${url}`)));
      expect(first).toBe(
        `Could not open ${url}: the browser could not load it (net::ERR_${code}). Retry once; if it fails again, check the address.`,
      );
    },
  );

  it.each([
    ["NS_ERROR_UNKNOWN_HOST", /the host name does not resolve\. Retrying will not help/],
    ["NS_ERROR_CONNECTION_REFUSED", /nothing accepted the connection\. Start the server or check the port/],
    ["NS_ERROR_PORT_ACCESS_NOT_ALLOWED", /refuses to open that port/],
    ["NS_ERROR_NET_TIMEOUT", /the connection timed out/],
    ["SSL_ERROR_UNKNOWN", /certificate is not trusted/],
    ["SEC_ERROR_UNKNOWN_ISSUER", /certificate is not trusted/],
    ["MOZILLA_PKIX_ERROR_SELF_SIGNED_CERT", /certificate is not trusted/],
    ["NS_ERROR_OFFLINE", /network is not reachable/],
    ["NS_ERROR_REDIRECT_LOOP", /redirects in a loop/],
    ["NS_BINDING_ABORTED; maybe frame was detached?", /started another navigation or a download/],
    ["NS_ERROR_NET_PARTIAL_TRANSFER", /closed the connection in the middle of the page/],
    ["NS_ERROR_NET_RESET", /closed the connection without a page/],
    ["NS_ERROR_NET_EMPTY_RESPONSE", /closed the connection without a page/],
    ["NS_ERROR_CORRUPTED_CONTENT", /could not load it \(NS_ERROR_CORRUPTED_CONTENT\)\. Retry once/],
  ])("says the same for Firefox's name of it: %s", (code, expected) => {
    const url = "https://shop.example/";
    const first = expectWellFormed(describeError(pw(`page.goto: ${code}`), { url }));
    expect(first.startsWith(`Could not open ${url}: `)).toBe(true);
    expect(first).toMatch(expected);
  });

  // WebKit's words are those of the network library it has on each system, and of the build itself.
  describe.each([
    {
      system: "macOS",
      unresolved: ["A server with the specified hostname could not be found."],
      refused: ["Could not connect to the server.", "Could not connect to the server. at https://shop.example/"],
      certificate: [
        "The certificate for this server is invalid. You might be connecting to a server that is pretending to be “shop.example”.",
        "A TLS error caused the secure connection to fail.",
      ],
      timedOut: ["The request timed out."],
      unreachable: ["The Internet connection appears to be offline."],
      closed: ["The network connection was lost."],
      cut: ["The network connection was lost in the middle of the page at https://shop.example/"],
      redirects: ["too many HTTP redirects"],
      proxy: ["There was a problem communicating with the web proxy server (HTTP)."],
    },
    {
      system: "Linux",
      unresolved: [
        "Error resolving “shop.example”: Name or service not known",
        "Could not connect to shop.example: Error resolving “shop.example”: Temporary failure in name resolution",
      ],
      refused: ["Could not connect to shop.example: Connection refused"],
      certificate: ["Unacceptable TLS certificate", "Error performing TLS handshake: The TLS connection was non-properly terminated."],
      timedOut: ["Request timed out", "Socket I/O timed out", "Could not connect to shop.example: Connection timed out"],
      unreachable: ["Could not connect to shop.example: Network is unreachable", "Could not connect to 10.0.0.9: No route to host"],
      closed: ["Connection terminated unexpectedly", "Error receiving data: Connection reset by peer", "Error sending data: Broken pipe"],
      cut: ["Connection terminated unexpectedly in the middle of the page at https://shop.example/"],
      redirects: ["Too many redirects"],
      proxy: ["Could not connect to proxy server 10.0.0.1: Connection refused"],
    },
    {
      system: "Windows",
      unresolved: ["Could not resolve hostname"],
      refused: ["Could not connect to server", "Couldn't connect to server"],
      certificate: ["SSL peer certificate or SSH remote key was not OK", "SSL connect error"],
      timedOut: ["Timeout was reached"],
      unreachable: [],
      closed: [
        "Server returned nothing (no headers, no data)",
        "Failure when receiving data from the peer",
        "Failed sending data to the peer",
      ],
      cut: ["Transferred a partial file", "Failure when receiving data from the peer in the middle of the page at https://shop.example/"],
      redirects: ["Number of redirects hit maximum amount"],
      proxy: ["Could not resolve proxy name"],
    },
  ])("says the same for WebKit's words on $system", ({ proxy, ...words }) => {
    const MEANING: Record<Exclude<keyof typeof words, "system">, RegExp> = {
      unresolved: /does not resolve/,
      refused: /nothing accepted the connection/,
      certificate: /certificate/,
      timedOut: /connection timed out/,
      unreachable: /not reachable/,
      closed: /closed the connection without a page/,
      cut: /closed the connection in the middle of the page/,
      redirects: /redirects in a loop/,
    };
    const url = "https://shop.example/";
    const cases = (Object.keys(MEANING) as Array<keyof typeof MEANING>).flatMap((what) => words[what].map((text) => [text, MEANING[what]] as const));

    it.each([
      ...cases,
      ["Not allowed to use restricted network port", /refuses to open that port/],
      ["Not allowed to use restricted network port 1: https://shop.example/", /refuses to open that port/],
      ["Aborted: 204 No Content", /another navigation or a download/],
      ["Load request cancelled", /another navigation or a download/],
      ["Load request cancelled; maybe frame was detached?", /another navigation or a download/],
      ["Frame load interrupted", /another navigation or a download/],
    ] as const)("%s", (text, expected) => {
      const first = expectWellFormed(describeError(pw(`page.goto: ${text}`), { url }));
      expect(first.startsWith(`Could not open ${url}: `)).toBe(true);
      expect(first).toMatch(expected);
    });

    // The advice for the site would be wrong.
    it.each(proxy)("leaves what is wrong with a proxy in those words: %s", (text) => {
      expect(describeError(pw(`page.goto: ${text}`), { url })).toBe(`page.goto: ${text}`);
    });
  });

  it("takes a site for a site when its name has the word proxy in it", () => {
    const text = "page.goto: Could not connect to proxy.example: Connection refused";
    expect(describeError(pw(text), { url: "https://proxy.example/" })).toMatch(/^Could not open https:\/\/proxy\.example\/: nothing accepted the connection/);
  });

  it("does not take such words inside another message for a page that did not open", () => {
    for (const text of ["page.evaluate: TypeError: got NS_ERROR_FAILURE", "page.evaluate: Error: Could not connect to the server."]) {
      expect(describeError(new Error(text))).toBe(text);
    }
  });

  it("says a navigation timeout can be retried with more time", () => {
    const raw = pw("page.goto: Timeout 1500ms exceeded.", '  - navigating to "http://127.0.0.1:57227/", waiting until "load"');
    const first = expectWellFormed(describeError(raw));
    expect(first).toMatch(/^Opening http:\/\/127\.0\.0\.1:57227\/ timed out after 1500 ms\. Retry with a larger timeout_ms/);
  });

  it("cuts a long address so the first line stays within the limit", () => {
    const url = `https://example.com/${"a".repeat(400)}`;
    const raw = pw(`page.goto: net::ERR_NAME_NOT_RESOLVED at ${url}`);
    const first = expectWellFormed(describeError(raw, { url }));
    expect(first).toMatch(/a…: the host name does not resolve/);
  });

  it("says an invalid viewport must be positive whole numbers", () => {
    const raw = new Error(
      "browserContext.newPage: Protocol error (Emulation.setDeviceMetricsOverride): Screen width and height values must be positive, not greater than 10000000",
    );
    expect(expectWellFormed(describeError(raw))).toMatch(/^The viewport is invalid: width and height must be positive whole numbers\./);
  });

  it("says a closed browser can be retried once", () => {
    const raw = new Error("page.goto: Target page, context or browser has been closed");
    expect(expectWellFormed(describeError(raw))).toMatch(/^The browser closed during the call\. Retry once/);
  });
});

describe("describeError: a page screenshot that timed out", () => {
  // As Chromium reports it while the page navigates to an address that does
  // not answer (the font check ran), and while a script keeps it busy.
  it.each([
    ["still navigating", pw("page.screenshot: Timeout 1500ms exceeded.", "  - taking page screenshot", "  - waiting for fonts to load...", "  - fonts loaded")],
    ["busy", pw("page.screenshot: Timeout 1500ms exceeded.", "  - taking page screenshot")],
  ])("says the page did not answer, not that an element is missing (%s)", (_case, raw) => {
    const first = expectWellFormed(describeError(raw));
    expect(first).toBe(
      "Taking the screenshot timed out after 1500 ms: the page is busy running a script, still navigating, or still loading a web font. Retry once the page has finished loading.",
    );
  });
});

describe("describeError: a page too long for one screenshot", () => {
  it("says what to ask for instead", () => {
    const raw = pw("page.screenshot: Protocol error (Page.screenshot): Cannot take screenshot larger than 32767");
    const first = expectWellFormed(describeError(raw));
    expect(first).toMatch(/too long.*Firefox.*full_page: false.*zoom.*leave out `browser`/);
  });

  it("does so for Chromium too, without sending the reader to another browser", () => {
    const raw = pw("page.screenshot: Protocol error (Page.captureScreenshot): Screenshot clip dimensions are too large");
    expect(expectWellFormed(describeError(raw))).toBe(
      "The page is too long for one screenshot. Pass full_page: false, or zoom on a part of it.",
    );
  });
});

describe("describeError: a missing browser", () => {
  it("keeps what the launcher says of one that is not installed", () => {
    expect(describeError(new Error(notInstalled("firefox")))).toBe(notInstalled("firefox"));
  });


  it("headless shell: call doctor with fix", () => {
    const raw = new Error(
      `browserType.launch: Executable doesn't exist at /b/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell\n${BANNER}`,
    );
    const text = describeError(raw);
    expect(expectWellFormed(text)).toMatch(/^The browser is not installed\. Call the doctor tool with fix: true/);
    expect(text).toMatch(/\nDetail: browserType\.launch: Executable doesn't exist at /);
  });

  it("full Chromium: ask for pixelcheck install --headed", () => {
    const raw = new Error(
      `browserType.launch: Executable doesn't exist at /b/chromium-1255/chrome-mac-arm64/Chromium\n${BANNER}`,
    );
    expect(expectWellFormed(describeError(raw))).toMatch(/pixelcheck install --headed/);
  });
});

describe("describeError: a browser that did not start", () => {
  it("says which command adds the libraries a Linux system lacks", () => {
    const raw = [
      "browserType.launch: ",
      "╔══════════════════════════════════════════════════════╗",
      "║ Host system is missing dependencies to run browsers. ║",
      "║ Please install them with the following command:      ║",
      "║     sudo npx playwright install-deps                 ║",
      "╚══════════════════════════════════════════════════════╝",
    ].join("\n");
    const [first = ""] = describeError(new Error(raw)).split("\n");
    expect(first).toMatch(/system lacks libraries.*`npx playwright install-deps`/);
    expect(first.length).toBeLessThanOrEqual(ERROR_LINE_MAX);
  });

  const shell = "/b/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell";

  it("says a launch that hung is the browser not starting, not a selector to check", () => {
    const raw = pw(
      "browserType.launch: Timeout 180000ms exceeded.",
      `  - <launching> ${shell} --disable-field-trial-config --headless`,
      "  - <launched> pid=4242",
    );
    // As `see` describes it: with the address it was asked to open.
    const text = describeError(raw, { url: "https://example.com/" });
    expect(expectWellFormed(text)).toBe(
      "The browser did not start within 180000 ms. Call the doctor tool to find out why, then retry.",
    );
    expect(text).not.toMatch(/selector|dom\.summary/);
    expect(text.split("\n")[1]).toBe("Detail: browserType.launch: Timeout 180000ms exceeded.");
  });

  it.each([
    [
      "it exits on start",
      `browserType.launch: Target page, context or browser has been closed\nBrowser logs:\n\n<launching> ${shell} --headless\n<launched> pid=4242\n[pid=4242] <process did exit: exitCode=1, signal=null>`,
    ],
    ["it cannot be run", `browserType.launch: spawn Unknown system error -88\nCall log:\n  - <launching> ${shell} --headless`],
  ])("says the browser could not start when %s", (_case, message) => {
    const text = describeError(new Error(message), { url: "https://example.com/" });
    expect(expectWellFormed(text)).toBe(
      "The browser could not start. Call the doctor tool to find out why, then retry.",
    );
    expect(text.split("\n")[1]).toBe(`Detail: ${message.split("\n")[0]}`);
  });

  it("quotes what the browser wrote before it ended, which is the only place that says why", () => {
    const text = describeError(
      new Error(
        "browserType.launch: Target page, context or browser has been closed\nBrowser logs:\n\n<launching> /b/webkit-2413/pw_run.sh --headless\n<launched> pid=42\n" +
          "[pid=42][err] error while loading shared libraries: libwoff2dec.so.1.0.2\n[pid=42][err] error while loading shared libraries: libwoff2dec.so.1.0.2\n" +
          "Call log:\n  - [pid=42][err] error while loading shared libraries: libwoff2dec.so.1.0.2",
      ),
    );
    expect(text.split("\n")).toEqual([
      "The browser could not start. Call the doctor tool to find out why, then retry.",
      "Detail: browserType.launch: Target page, context or browser has been closed. The browser said: error while loading shared libraries: libwoff2dec.so.1.0.2",
    ]);
    // A page's error that quotes such a line is not a browser that did not start.
    expect(describeError(new Error("page.goto: net::ERR_FAILED at http://a.test/\n[pid=1][err] made up"))).not.toContain("made up");
  });
});

/** The error the Anthropic SDK throws for an API reply with this status and body. */
function apiError(status: number, type: string, message: string): Error {
  return APIError.generate(
    status,
    { type: "error", error: { type, message }, request_id: "req_test" },
    undefined,
    new Headers(),
  );
}

describe("describeError: Anthropic API failures", () => {
  it("says a rejected key must be replaced, and keeps the API's reply as the detail", () => {
    const text = describeError(apiError(401, "authentication_error", "invalid x-api-key"));
    expectWellFormed(text);
    const [head, detail] = text.split("\n");
    expect(head).toBe(
      "The Anthropic API rejected ANTHROPIC_API_KEY: the key is wrong, revoked or expired. Set a valid key and restart PixelCheck; retrying unchanged fails the same way.",
    );
    expect(detail).toContain('Detail: 401 {"type":"error","error":{"type":"authentication_error"');
  });

  it("says an account without credit needs credit, not a retry", () => {
    const err = apiError(400, "invalid_request_error", "Your credit balance is too low to access the Anthropic API.");
    expect(describeError(err).split("\n")[0]).toMatch(/^The Anthropic account behind ANTHROPIC_API_KEY has no credit left\./);
  });

  it.each([
    [403, "permission_error", /^The Anthropic API refused the request: ANTHROPIC_API_KEY may not use/],
    [404, "not_found_error", /^The Anthropic API does not know the requested model\./],
    [429, "rate_limit_error", /^The Anthropic API rate limit was reached\. Wait a minute, then retry\./],
    [529, "overloaded_error", /^The Anthropic API is overloaded\. Retry in a minute\./],
    [500, "api_error", /^The Anthropic API had an internal error\. Retry once/],
  ])("describes a %i %s", (status, type, expected) => {
    expect(describeError(apiError(status, type, "x")).split("\n")[0]).toMatch(expected);
  });

  it("says a missing key must be set", () => {
    expect(describeError(new Error("ANTHROPIC_API_KEY not set")).split("\n")[0]).toBe(
      "ANTHROPIC_API_KEY is not set, so no model can be called. Set it where PixelCheck runs (for MCP, the server's env in the client config), then retry.",
    );
  });

  it("leaves a 401 that is not from the Anthropic API alone", () => {
    expect(describeError(new Error("401 Unauthorized"))).toBe("401 Unauthorized");
    expect(describeError(new Error("529 overloaded"))).toBe("529 overloaded");
  });

  it("reads the SDK's message when only the text of the error is left", () => {
    const text = apiError(429, "rate_limit_error", "x").message;
    expect(describeError(new Error(text)).split("\n")[0]).toMatch(/^The Anthropic API rate limit was reached\./);
  });

  it("does not take text from the page under test for an API failure", () => {
    // An AI product under test can show these words itself. Playwright quotes
    // the page's elements in its call log, and a page script's error in its
    // message; the browser's own summary must win.
    const toast =
      '<div class="toast">Your credit balance is too low. {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}</div>';
    const click = describeError(
      pw(
        "page.click: Timeout 1500ms exceeded.",
        "  - waiting for locator('#go')",
        '    - locator resolved to <button id="go">Go</button>',
        `    - ${toast} intercepts pointer events`,
      ),
      { action: "click", selector: "#go" },
    );
    expect(click.split("\n")[0]).toMatch(/^Click on #go did not happen: <div class="toast">.* is covering it\./);

    const script = describeError(
      new Error('page.evaluate: Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}'),
    );
    expect(script).not.toMatch(/Anthropic/);

    const keyLine = describeError(new Error("page.evaluate: Error: config check failed\nANTHROPIC_API_KEY not set"));
    expect(keyLine).not.toMatch(/ANTHROPIC_API_KEY is not set/);
  });
});

describe("describeError: already described", () => {
  it("returns a described error unchanged, so describing twice changes nothing", () => {
    const once = describeError(pw("page.goto: net::ERR_NAME_NOT_RESOLVED at https://nope.invalid/"));
    expect(describeError(new Error(once))).toBe(once);
  });

  it("keeps the browser launcher's own description, reason included", () => {
    const launcher =
      "The browser is not installed and installing it failed. Call the doctor tool with fix: true, then retry.\n" +
      "Install error: offline\n" +
      "Detail: browserType.launch: Executable doesn't exist at /b/chromium_headless_shell-1255/x";
    expect(describeError(new Error(launcher))).toBe(launcher);
  });
});

describe("describeError: anything else", () => {
  it("keeps an unrecognised error's own lines, without colour codes or call log", () => {
    const raw = new Error(`\u001b[31mSomething odd happened\u001b[39m\nsecond line\nCall log:\n${DIM("  - noise")}`);
    expect(describeError(raw)).toBe("Something odd happened\nsecond line");
  });

  it("cuts an unrecognised first line to the limit and keeps the rest", () => {
    const text = describeError(new Error(`${"x".repeat(500)}\nnext`));
    const [first, second] = text.split("\n");
    expect(first).toHaveLength(ERROR_LINE_MAX);
    expect(first!.endsWith("…")).toBe(true);
    expect(second).toBe("next");
  });

  it("accepts a non-Error value", () => {
    expect(describeError("plain text")).toBe("plain text");
  });
});

describe("clipFirstLine", () => {
  it("cuts only the first line", () => {
    expect(clipFirstLine(`${"y".repeat(250)}\nkeep this whole line`)).toBe(`${"y".repeat(199)}…\nkeep this whole line`);
    expect(clipFirstLine("short")).toBe("short");
  });
});

describe("a wait for an element that did not end", () => {
  // As Playwright writes them, without its colours.
  const wait = (log: string): Error => Object.assign(new Error(`page.waitForSelector: Timeout 1000ms exceeded.\nCall log:\n${log}\n`), { name: "TimeoutError" });
  const first = (err: Error, action?: string): string => describeError(err, { action, selector: "#total" }).split("\n")[0]!;

  it("does not advise to wait first", () => {
    const line = first(wait("  - waiting for locator('#total') to be visible"), "wait_for");
    expect(line).toBe("No element matches #total after 1000 ms. Check the selector against dom.summary, or raise timeout_ms if the page needs longer.");
    expect(describeError(new Error("page.click: Timeout 1000ms exceeded.\nCall log:\n  - waiting for locator('#total')\n"), { selector: "#total" })).toContain("add a wait_for step first");
  });

  it("says that the element is there and cannot be seen", () => {
    const hidden = wait("  - waiting for locator('#total') to be visible\n    8 × locator resolved to hidden <p id=\"total\"></p>");
    expect(first(hidden, "wait_for")).toBe('#total is on the page, but still hidden or empty after 1000 ms. Do what shows it first, or wait with state: "attached".');
    // The wait_for argument of a page tool has no state.
    expect(first(hidden)).toBe("#total is on the page, but still hidden or empty after 1000 ms. Do what shows it first, or wait for something else.");
    const several = wait("  - waiting for locator('.m') to be visible\n    8 × locator resolved to 2 elements. Proceeding with the first one: <i class=\"m\" hidden=\"\">1</i>");
    expect(first(several, "wait_for")).toMatch(/^The first of 2 elements #total matches is on the page, but still hidden/);
  });

  it("says that the element is still there when it was to go", () => {
    expect(first(wait("  - waiting for locator('#total') to be hidden\n    8 × locator resolved to visible <h1>Hi</h1>"), "wait_for")).toBe(
      "#total is still visible after 1000 ms. Look at what keeps it there, or raise timeout_ms if the page needs longer.",
    );
  });

  it("does not take what the page has written for a line of the log", () => {
    const line = first(wait("  - waiting for locator('#total') to be visible\n    2 × locator resolved to visible <p>- locator resolved to hidden to be hidden</p>"), "wait_for");
    expect(line).not.toMatch(/hidden|still visible/);
  });
});
