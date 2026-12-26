/**
 * The real MCP server (dist/) with browser sessions, for
 * tests/integration/session-process-end.test.ts. No tool opens a session
 * yet, so the test asks for them over the IPC channel; the server's stdin
 * and stdout are the MCP client's as always.
 *
 * A message is { id, do, name, url?, options? }, the answer { id, value } or
 * { id, error: { name, code, message } }.
 */
/* global document -- in the function that runs in the page */
import * as path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const dist = (file) => import(pathToFileURL(path.resolve("dist", file)).href);
const { runMcpServer } = await dist("mcp/server.js");
const { browserSessions } = await dist("core/session/index.js");
const { gotoChecked } = await dist("core/net-guard/navigation.js");
const { beginChainFor } = await dist("core/net-guard/scope.js");

const visit = async (page, url) => {
  beginChainFor(page, url);
  await gotoChecked(page, url);
  return page.url();
};

const actions = {
  /** Open a url in a session. */
  visit: ({ name, url, options }) =>
    browserSessions().run({ name, tool: "act", options }, async (lease) => {
      await visit(lease.page, url);
      return { url: lease.page.url(), notices: lease.notices.map((n) => n.code) };
    }),
  /** The page an earlier call left. */
  read: ({ name }) =>
    browserSessions().run({ name, tool: "see", needsPage: true }, async (lease) => ({
      url: lease.page.url(),
      cookie: await lease.page.evaluate(() => document.cookie),
    })),
};

process.on("message", async (message) => {
  let answer;
  try {
    answer = { id: message.id, value: await actions[message.do](message) };
  } catch (err) {
    answer = { id: message.id, error: { name: err.name, code: err.code, message: err.message } };
  }
  if (process.connected) process.send(answer);
});
// The channel is the test's, not a reason for the server to go on running.
process.channel.unref();

await runMcpServer();
process.send({ ready: true });
