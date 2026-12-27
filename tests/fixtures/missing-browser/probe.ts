/**
 * Run by tests/missing-browser.test.ts in a child process whose
 * PLAYWRIGHT_BROWSERS_PATH points at an empty folder (Playwright reads it
 * when it loads, so it cannot be changed inside the test process). Calls
 * `see` and `act` through the real MCP handlers and prints each reply.
 *
 * Headed calls need full Chromium, which is never auto-installed. For
 * headless calls the auto-install is replaced by one that fails at once,
 * so the test never downloads a browser.
 */
import { buildDefaultRegistry } from "../../../src/mcp/server.js";
import { _setEnsureHeadlessShellForTests } from "../../../src/core/browser-install.js";
import { textOf } from "../../helpers/reply-text.js";

const registry = buildDefaultRegistry();
// No browser opens, so nothing is ever sent to this address. A loopback
// address keeps the URL check from looking a name up in DNS: a host name
// was looked up before each call, and on a runner whose DNS answered
// slowly the four calls outlasted the test's time limit. A loopback block
// set where the tests run would refuse it before the browser is looked
// for, so it is cleared here.
const url = "http://127.0.0.1:9/";
delete process.env.PIXELCHECK_BLOCK_LOOPBACK;

async function call(tool: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const r = await registry.get(tool)!.handler(args);
  return { isError: r.isError === true, text: textOf(r.content[0]) };
}

let healCalls = 0;
_setEnsureHeadlessShellForTests(async () => {
  healCalls++;
  return {
    status: "error",
    message: "self-heal failed: getaddrinfo ENOTFOUND cdn.playwright.dev. Fallback: `npx playwright install chromium-headless-shell`.",
  };
});

const out = {
  seeHeaded: await call("see", { url, headless: false }),
  actHeaded: await call("act", { url, steps: [], headless: false }),
  healCallsAfterHeaded: healCalls,
  seeHeadless: await call("see", { url }),
  actHeadless: await call("act", { url, steps: [] }),
  healCallsAfterHeadless: healCalls,
};
process.stdout.write(JSON.stringify(out));
