/**
 * The person at the computer, for tests of a handoff.
 *
 * Loaded into the MCP server's process before the server (`--import`), it
 * keeps hold of each browser that is opened and does in it what it is told
 * over a local port: type, click, answer a dialog, open a tab, close the
 * window. Its keys and clicks reach the page the way a keyboard's do. The
 * server is not changed and does not know.
 *
 * With PERSON_HIDES_WINDOW=1 a browser that should have a window is opened
 * without one, for a machine that has no screen.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import { chromium } from "playwright";

let context;
const dialogs = new Map();

const launch = chromium.launchPersistentContext.bind(chromium);
chromium.launchPersistentContext = async (dir, options) => {
  const hide = process.env.PERSON_HIDES_WINDOW === "1";
  context = await launch(dir, hide ? { ...options, headless: true } : options);
  context.asked = options.headless;
  return context;
};

const front = () => context.pages()[0];
const browserSession = () => context.browser().newBrowserCDPSession();

const actions = {
  look: async () => ({
    /** What PixelCheck asked for, and what the browser says it is. */
    askedForWindow: context.asked === false,
    agent: await front().evaluate(() => navigator.userAgent),
    tabs: await Promise.all(context.pages().map(async (p) => ({ url: p.url(), title: await p.title() }))),
  }),
  type: async ({ into, text }) => {
    await front().click(into);
    await front().keyboard.type(text);
  },
  click: async ({ on }) => front().click(on),
  /** Without waiting: the click opens a dialog, and ends when that is answered. */
  startDialog: async ({ on }) => {
    const page = front();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Page.enable");
    const opened = new Promise((resolve) => cdp.once("Page.javascriptDialogOpening", resolve));
    void page.click(on).catch(() => undefined);
    await opened;
    dialogs.set(page, cdp);
  },
  answer: async () => dialogs.get(front()).send("Page.handleJavaScriptDialog", { accept: true }),
  goto: async ({ url }) => void (await front().goto(url).catch(() => undefined)),
  openTab: async ({ url }) => void (await (await browserSession()).send("Target.createTarget", { url })),
  done: async () => {
    for (const page of context.pages()) {
      if (!(await page.title()).startsWith("PixelCheck:")) continue;
      // The button closes its own tab, which the click can report as a failure. What counts is that the tab closes.
      const closed = page.waitForEvent("close", { timeout: 10_000 });
      let failure = "";
      const click = page.click("button").catch((err) => void (failure = String(err)));
      await closed.catch((err) => {
        throw new Error(`the tab did not close: ${failure || err}`);
      });
      return click;
    }
    throw new Error("there is no tab of PixelCheck's own");
  },
  closeWindow: async () => {
    const cdp = await browserSession();
    const { targetInfos } = await cdp.send("Target.getTargets");
    for (const { targetId, type } of targetInfos) {
      if (type === "page") await cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
    }
  },
};

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += String(chunk)));
  req.on("end", async () => {
    try {
      const { action, ...args } = JSON.parse(body);
      res.end(JSON.stringify((await actions[action](args)) ?? {}));
    } catch (err) {
      res.writeHead(500).end(String(err));
    }
  });
});
server.listen(0, "127.0.0.1", () => fs.writeFileSync(process.env.PERSON_PORT_FILE, String(server.address().port)));
server.unref();
