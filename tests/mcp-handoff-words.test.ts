/**
 * What the AI is told when it gives the browser to a person and when it asks
 * whether they are done: what was lost on the way, how it ends, which sites
 * open. The sessions themselves are tested in handoff.test.ts.
 */
import { beforeEach, expect, it, vi } from "vitest";

const sessions = vi.hoisted(() => ({ handOver: vi.fn(), waitForPerson: vi.fn() }));
vi.mock("../src/core/session/index.js", async (original) => ({
  ...(await original<typeof import("../src/core/session/index.js")>()),
  browserSessions: () => sessions,
}));

import { handoffTool, waitForHumanTool } from "../src/mcp/tools/handoff.js";
import { textOf } from "./helpers/reply-text.js";

const reply = async (tool: typeof handoffTool): Promise<Record<string, unknown>> =>
  JSON.parse(textOf((await tool.handler({ session: "shop" })).content[0])) as Record<string, unknown>;
const withPerson = { status: "with_person", msLeft: 89_100, onBlockPage: false };

beforeEach(() => {
  sessions.handOver.mockReset();
  sessions.waitForPerson.mockReset();
});

it("says what to tell the person, and no more than that when nothing was lost", async () => {
  sessions.handOver.mockResolvedValue({ state: withPerson });
  const got = await reply(handoffTool);
  expect(got).toMatchObject({ session: "shop", status: "with_person", seconds_left: 90 });
  expect(got.message).toMatch(/^The browser window is your user's now\. Tell them what to do in it, and to press Done in its tab "[^"]+" when they are finished\. Then call wait_for_human\./);
  expect(got.message).not.toMatch(/opened again|Only these sites|stands in the way/);
});

it("says that it also ends by itself on a page that keeps visitors out, and which sites open", async () => {
  sessions.handOver.mockResolvedValue({ state: { ...withPerson, onBlockPage: true }, sites: ["shop.example", "pay.example"] });
  const { message } = await reply(handoffTool);
  expect(message).toContain("when they are finished. It also ends when the page that stands in the way is gone.");
  expect(message).toMatch(/Only these sites open in it: shop\.example, pay\.example\.$/);
});

it("names everything a session lost that had to be opened again with a window", async () => {
  sessions.handOver.mockResolvedValue({ state: withPerson, reopened: { otherTabs: 2, pageMissing: true, notSaved: true } });
  const { message } = await reply(handoffTool);
  expect(message).toMatch(/^The session had no window, so it was opened again with one, at the same address\. What had been typed and not sent is lost\. /);
  expect(message).toContain("Its other tabs (2) were not opened again.");
  expect(message).toContain("The page did not finish loading; the person can reload it.");
  expect(message).toContain("a sign-in from its last minute may be missing.");
});

it("while the person is busy, says to ask again; afterwards, how it ended", async () => {
  sessions.waitForPerson.mockResolvedValueOnce(withPerson);
  expect(await reply(waitForHumanTool)).toMatchObject({ status: "with_person", seconds_left: 90, message: expect.stringMatching(/^Still waiting/) as string });
  sessions.waitForPerson.mockResolvedValueOnce({ status: "done", text: "The person pressed Done." });
  const done = await reply(waitForHumanTool);
  expect(done).toMatchObject({ status: "done", message: "The person pressed Done." });
  expect(done).not.toHaveProperty("seconds_left");
});
