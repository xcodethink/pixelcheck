/**
 * `session` — the browsers that `see` and `act` keep open under a name.
 *
 * Lists them and closes them. They are opened by the first `see` or `act`
 * call that uses a name, not here, and close by themselves when they are not
 * used for a while and when the server stops.
 */
import { SessionResultSchema, type SessionResult } from "../../core/result-schema.js";
import { browserSessions, SessionError, type SessionInfo } from "../../core/session/index.js";
import { redactUrl } from "../../core/url-redaction.js";
import { newPageTextMarker, type PageTextMarker } from "../page-text.js";
import type { ToolDefinition } from "../registry.js";
import { stampedTextResult, type ToolResult } from "../result.js";

const inputSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["list", "close"] },
    session: {
      type: "string",
      description: "The session's name. Leave it out for all sessions of this server.",
    },
  },
  required: ["action"],
};

function described(info: SessionInfo, marker: PageTextMarker): SessionResult["sessions"][number] {
  const { name, url, tabs, headless, busyWith, unusedMs } = info;
  return {
    name,
    // The page writes its address, so it is fenced like the rest of its text.
    url: url === "about:blank" ? null : marker.wrap(redactUrl(url), url),
    tabs,
    headless,
    ...(busyWith !== undefined ? { busy_with: busyWith } : { unused_seconds: Math.round(unusedMs / 1000) }),
  };
}

/** Close the sessions `names`, each after the call it is busy with. */
async function close(names: string[]): Promise<Pick<SessionResult, "closed" | "not_closed">> {
  const closed: string[] = [];
  const failed: NonNullable<SessionResult["not_closed"]> = [];
  await Promise.all(
    names.map(async (name) => {
      try {
        if (await browserSessions().close(name)) closed.push(name);
        else failed.push({ name, error: "No session of this server has that name." });
      } catch (err) {
        failed.push({
          name,
          error: err instanceof Error ? err.message : String(err),
          ...(err instanceof SessionError ? { error_code: err.code } : {}),
        });
      }
    }),
  );
  return { closed, ...(failed.length > 0 ? { not_closed: failed } : {}) };
}

async function handler(args: Record<string, unknown>): Promise<ToolResult> {
  const name = typeof args.session === "string" ? args.session : undefined;
  const wanted = (s: { name: string }): boolean => name === undefined || s.name === name;
  const done =
    args.action === "close"
      ? await close(name === undefined ? browserSessions().list().map((s) => s.name) : [name])
      : undefined;
  const marker = newPageTextMarker();
  const open = browserSessions().list();
  const result = {
    ...done,
    // After a close, all that is left; otherwise what was asked for.
    sessions: (done ? open : open.filter(wanted)).map((s) => described(s, marker)),
  };
  const reply = stampedTextResult("SessionResult", SessionResultSchema, result as SessionResult);
  return done?.not_closed?.some((s) => s.error_code !== undefined) ? { ...reply, isError: true } : reply;
}

export const sessionTool: ToolDefinition = {
  name: "session",
  description:
    "The browsers that see and act keep open under a `session` name. list: each one's page, number of tabs, and how long it has been unused. close: close one, or all; its tabs and sign-ins are gone. No API key.",
  kind: "meta",
  resultSchema: "SessionResult",
  cacheable: false,
  costEstimateUsd: { typical: 0, min: 0, max: 0, unit: "per_call" },
  sideEffects: ["state_changing"],
  // It closes PixelCheck's own browsers and opens no page.
  annotations: { openWorldHint: false },
  requires: { apiKeys: [], browser: false },
  strictArgs: true,
  inputSchema,
  handler,
};
