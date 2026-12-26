/**
 * `session` — the browsers that `see` and `act` keep open under a name, what
 * was seen in them, and the sign-ins they save.
 *
 * Lists and closes the browsers, exports the evidence of one, also after it
 * was closed, and deletes a saved profile. They are opened
 * by the first `see` or `act` call that uses a name, not here, and close by
 * themselves when they are not used for a while and when the server stops.
 */
import { exportEvidence } from "../../core/evidence/export.js";
import { BEFORE_SHARING } from "../../core/evidence/markdown.js";
import { evidenceOf, recordedSessions } from "../../core/evidence/record.js";
import { SessionResultSchema, type SessionResult } from "../../core/result-schema.js";
import { browserSessions, SessionArgumentError, SessionError, savedProfiles, type SessionInfo } from "../../core/session/index.js";
import { redactUrl } from "../../core/url-redaction.js";
import { newPageTextMarker, type PageTextMarker } from "../page-text.js";
import type { ToolDefinition } from "../registry.js";
import { stampedTextResult, type ToolResult } from "../result.js";
import { noticeText, withNotices } from "../session-call.js";

const inputSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["list", "close", "forget", "export"] },
    session: {
      type: "string",
      description: "The session's name. Leave it out for all sessions of this server.",
    },
    profile: { type: "string", description: "For forget: the saved profile to delete." },
    folder: { type: "string", description: "For export: a new folder in the project. Default: one in ~/.pixelcheck/exports." },
  },
  required: ["action"],
};

function described(info: SessionInfo, marker: PageTextMarker): SessionResult["sessions"][number] {
  const { name, url, tabs, headless, browser, profile, notSavedMs, sites, busyWith, unusedMs } = info;
  return {
    name,
    // The page writes its address, so it is fenced like the rest of its text.
    url: url === undefined || url === "about:blank" ? null : marker.wrap(redactUrl(url), url),
    tabs,
    headless,
    ...(browser !== undefined ? { browser } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(notSavedMs !== undefined ? { saved_in_seconds: Math.ceil(notSavedMs / 1000) } : {}),
    ...(sites !== undefined ? { sites } : {}),
    ...(busyWith !== undefined ? { busy_with: busyWith } : { unused_seconds: Math.round(unusedMs / 1000) }),
  };
}

/** What an action did, and what the reply says after the result. */
interface Done extends Pick<SessionResult, "closed" | "not_closed" | "forgotten" | "exported"> {
  notices: string[];
}

/** Close the sessions `names`, each after the call it is busy with. */
async function close(names: string[]): Promise<Done> {
  const closed: string[] = [];
  const failed: NonNullable<SessionResult["not_closed"]> = [];
  const notices: string[] = [];
  await Promise.all(
    names.map(async (name) => {
      try {
        const said = await browserSessions().close(name);
        if (!said) {
          failed.push({ name, error: "No session of this server has that name." });
          return;
        }
        closed.push(name);
        notices.push(...said.map(noticeText));
      } catch (err) {
        failed.push({
          name,
          error: err instanceof Error ? err.message : String(err),
          ...(err instanceof SessionError ? { error_code: err.code } : {}),
        });
      }
    }),
  );
  return { closed, ...(failed.length > 0 ? { not_closed: failed } : {}), notices };
}

async function forget(profile: unknown): Promise<Done> {
  if (typeof profile !== "string") throw new SessionArgumentError("forget needs `profile`: the name of the saved profile to delete.");
  if (!(await browserSessions().forget(profile))) {
    const names = savedProfiles();
    throw new SessionArgumentError(
      `There is no saved profile ${profile}. ${names.length > 0 ? `The saved profiles are: ${names.join(", ")}.` : "No profile is saved."}`,
    );
  }
  return { forgotten: profile, notices: [] };
}

const HOW_TO_USE =
  "Read evidence.md. To write about the site, start from document-template.md: say only what the evidence shows, name its source (s3), and list the pages that are not covered. The levels are PixelCheck's own; do not raise one.";

async function exported(name: string | undefined, folder: unknown): Promise<Done> {
  if (name === undefined) throw new SessionArgumentError("export needs `session`: the name of the session to export.");
  const evidence = evidenceOf(name);
  if (!evidence) {
    const names = recordedSessions();
    throw new SessionArgumentError(
      `Nothing is recorded of a session ${name} since this server was started. ${names.length > 0 ? `Recorded are: ${names.join(", ")}.` : "see and act record what they do in a `session`."}`,
    );
  }
  return { exported: await exportEvidence(evidence, typeof folder === "string" ? folder : undefined), notices: [`${HOW_TO_USE} ${BEFORE_SHARING} Tell your user so.`] };
}

async function act(args: Record<string, unknown>, name: string | undefined): Promise<Done | undefined> {
  if (args.action !== "forget" && (args.profile ?? undefined) !== undefined) {
    // Without this, close would go on to close every session.
    throw new SessionArgumentError(`\`profile\` is only for forget. For ${String(args.action)}, name the session with \`session\`.`);
  }
  if (args.action !== "export" && (args.folder ?? undefined) !== undefined) throw new SessionArgumentError("`folder` is only for export.");
  if (args.action === "export") return exported(name, args.folder);
  if (args.action === "close") return close(name === undefined ? browserSessions().list().map((s) => s.name) : [name]);
  if (args.action === "forget") return forget(args.profile);
  return undefined;
}

async function handler(args: Record<string, unknown>): Promise<ToolResult> {
  const name = typeof args.session === "string" ? args.session : undefined;
  const { notices = [], ...done }: Partial<Done> = (await act(args, name)) ?? {};
  const listed = args.action === "list" && name !== undefined;
  const marker = newPageTextMarker();
  const result = {
    ...done,
    // After a close, all that is left; otherwise what was asked for.
    sessions: browserSessions()
      .list()
      .filter((s) => !listed || s.name === name)
      .map((s) => described(s, marker)),
    saved_profiles: savedProfiles(),
  };
  const reply = withNotices(stampedTextResult("SessionResult", SessionResultSchema, result as SessionResult), notices);
  return done.not_closed?.some((s) => s.error_code !== undefined) ? { ...reply, isError: true } : reply;
}

export const sessionTool: ToolDefinition = {
  name: "session",
  description:
    "The browsers that see and act keep open under a `session` name. list: each one's page, number of tabs, how long it has been unused and whether its sign-ins are saved. close: close one, or all; its tabs are gone, and its sign-ins unless they are saved in a `profile`. forget: delete a saved profile. export: write what see and act did and saw in one to a folder, to write a document from: each page with how far it was covered (found, tried, seen, checked), screenshots, actions, network calls without values, and what was not covered. No API key.",
  kind: "meta",
  resultSchema: "SessionResult",
  cacheable: false,
  costEstimateUsd: { typical: 0, min: 0, max: 0, unit: "per_call" },
  sideEffects: ["state_changing", "fs_writes_artifacts"],
  // It closes PixelCheck's own browsers and opens no page.
  annotations: { openWorldHint: false },
  requires: { apiKeys: [], browser: false },
  strictArgs: true,
  inputSchema,
  handler,
};
