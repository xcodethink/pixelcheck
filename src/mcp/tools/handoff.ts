/**
 * `handoff` and `wait_for_human` — a session's browser window in a person's
 * hands, for what PixelCheck does not do itself: answer a CAPTCHA, sign in
 * with a password the AI should not see, approve something.
 *
 * The first gives the browser away, the second waits in short calls until it
 * is back, so that the AI can tell its user what it is waiting for. What
 * happens in between is in src/core/session/handoff.ts.
 */
import { evidenceOf } from "../../core/evidence/record.js";
import { HandoffResultSchema, type HandoffResult } from "../../core/result-schema.js";
import { browserSessions, DONE_TAB, type HandedOver, type HandoffState } from "../../core/session/index.js";
import type { ToolDefinition } from "../registry.js";
import { stampedTextResult, type ToolResult } from "../result.js";

const inputSchema = {
  type: "object",
  properties: { session: { type: "string", description: "The session's name." } },
  required: ["session"],
};

function reply(session: string, state: HandoffState, message: string): ToolResult {
  const result = {
    session,
    status: state.status,
    ...(state.status === "with_person" ? { seconds_left: Math.ceil(state.msLeft / 1000) } : {}),
    message,
  };
  return stampedTextResult("HandoffResult", HandoffResultSchema, result as HandoffResult);
}

/** What the AI has to know, and tell its user, before the person starts. */
function handedOverText({ state, sites, reopened }: HandedOver): string {
  const blocked = state.status === "with_person" && state.onBlockPage;
  const lost = [
    ...(reopened ? ["The session had no window, so it was opened again with one, at the same address. What had been typed and not sent is lost."] : []),
    ...(reopened?.otherTabs ? [`Its other tabs (${reopened.otherTabs}) were not opened again.`] : []),
    ...(reopened?.pageMissing ? ["The page did not finish loading; the person can reload it."] : []),
    ...(reopened?.notSaved ? ["Its old browser did not close and was killed, so a sign-in from its last minute may be missing."] : []),
  ];
  return [
    ...lost,
    `The browser window is your user's now. Tell them what to do in it, and to press Done in its tab "${DONE_TAB}" when they are finished` +
      `${blocked ? ". It also ends when the page that stands in the way is gone" : ""}.`,
    "Then call wait_for_human. Until it says that they are done, no call can use this session, no screenshot is taken, and nothing they type is recorded.",
    "Tell them too that the window closes when your conversation ends.",
    ...(sites ? [`Only these sites open in it: ${sites.join(", ")}.`] : []),
  ].join(" ");
}

const STILL_WAITING =
  "Still waiting: the person has not finished. Call wait_for_human again, or tell your user what you are waiting for and end your turn; the browser stays theirs meanwhile.";

const name = (args: Record<string, unknown>): string => args.session as string;

const shared = {
  kind: "meta",
  resultSchema: "HandoffResult",
  cacheable: false,
  costEstimateUsd: { typical: 0, min: 0, max: 0, unit: "per_call" },
  strictArgs: true,
  inputSchema,
} satisfies Partial<ToolDefinition>;

export const handoffTool: ToolDefinition = {
  ...shared,
  name: "handoff",
  description:
    "Give a session's browser window to your user, to pass a CAPTCHA, sign in or approve something; then call wait_for_human. Nothing they type is recorded. Needs a session with `headless: false`, or with a `profile`: that one is opened again with a window, at the same address, and loses unsent input. The window closes when your conversation ends.",
  // Opening a session again with a window loads its page again.
  sideEffects: ["navigation", "state_changing"],
  requires: { apiKeys: [], browser: true },
  handler: async (args) => {
    const handed = await browserSessions().handOver(name(args));
    evidenceOf(name(args))?.interrupted("A person had the browser. What they did in it is not recorded.");
    return reply(name(args), handed.state, handedOverText(handed));
  },
};

export const waitForHumanTool: ToolDefinition = {
  ...shared,
  name: "wait_for_human",
  description:
    "Wait up to 45 s for your user to finish after handoff. status with_person: not yet; call it again, or tell them. Any other status: the browser is yours again; look with see first.",
  sideEffects: [],
  requires: { apiKeys: [], browser: false },
  handler: async (args) => {
    const state = await browserSessions().waitForPerson(name(args));
    return reply(name(args), state, "text" in state ? state.text : STILL_WAITING);
  },
};
