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

const registry = buildDefaultRegistry();
const url = "https://example.com/";

async function call(tool: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const r = await registry.get(tool)!.handler(args);
  return { isError: r.isError === true, text: r.content[0]!.text };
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
