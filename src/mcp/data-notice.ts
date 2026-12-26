/**
 * A one-time note on where page content goes when a tool uses a model.
 *
 * The first successful reply that billed a model call gets one extra text
 * block saying that page content went to the Anthropic API. The
 * note is shown once per PixelCheck home, not once per process: a marker
 * file records that it was shown. The marker is not a record of consent;
 * the model that reads the note is not the person who would consent.
 *
 * "Billed a model call" is read from the result's `cost_usd` (or
 * `total_cost_usd` for audits and calibration). It is zero when no model
 * was called (`see` without a vision step, `act` with fixed steps only) and
 * on a result-cache hit, which sends nothing. Only tools that declare
 * ANTHROPIC_API_KEY, needed or optional, count: `get_last_report` repeats a past audit's cost
 * without sending anything.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { pixelcheckHome } from "../core/home-dir.js";
import type { ToolDefinition } from "./registry.js";
import type { ToolContent, ToolResult } from "./result.js";

export const DATA_NOTICE =
  "Note, shown once: to answer this call, PixelCheck sent page content " +
  "(screenshots, page text, or both) to the Anthropic API, using the ANTHROPIC_API_KEY " +
  "set for this server. Every call that uses a model does the same. A page behind a " +
  "login can show personal data; mention this to the user if they may not know.";

/**
 * The tools that can call a model: those whose definition lists
 * ANTHROPIC_API_KEY among the keys it needs or can use. Read from the definitions so a
 * new model-backed tool is covered without editing a list here.
 */
export function modelToolNames(
  tools: readonly ToolDefinition<ToolContent>[],
): ReadonlySet<string> {
  return new Set(
    tools
      .filter(({ requires }) => [...requires.apiKeys, ...(requires.optionalApiKeys ?? [])].includes("ANTHROPIC_API_KEY"))
      .map((t) => t.name),
  );
}

function positive(v: unknown): boolean {
  return typeof v === "number" && v > 0;
}

/**
 * True when `result`, returned by tool `name`, worked and billed a model
 * call. `modelTools` comes from {@link modelToolNames}.
 */
export function replyBilledModel(
  name: string,
  result: ToolResult<ToolContent>,
  modelTools: ReadonlySet<string>,
): boolean {
  if (result.isError || !modelTools.has(name)) return false;
  const first = result.content[0];
  if (first?.type !== "text") return false;
  const text = first.text;
  try {
    const value = JSON.parse(text) as Record<string, unknown> | null;
    return positive(value?.cost_usd) || positive(value?.total_cost_usd);
  } catch {
    return false;
  }
}

/** Where the "already shown" marker lives. */
export function dataNoticeMarkerPath(): string {
  return path.join(pixelcheckHome(), "notices", "page-content-sent-to-model");
}

type FsLike = Pick<typeof fs, "mkdirSync" | "openSync" | "writeSync" | "closeSync">;

/**
 * A function that returns {@link DATA_NOTICE} for the first reply that
 * billed a model call, and null for every other reply.
 *
 * The marker is created with an exclusive open, so of several servers
 * finishing such a call at once, one shows the note. If the marker cannot
 * be written (a read-only home), the note is shown once per process.
 * `modelTools` comes from {@link modelToolNames}.
 */
export function makeDataNotice(
  modelTools: ReadonlySet<string>,
  markerPath: string = dataNoticeMarkerPath(),
  fsImpl: FsLike = fs,
): (name: string, result: ToolResult<ToolContent>) => string | null {
  let settled = false;
  return (name, result) => {
    if (settled || !replyBilledModel(name, result, modelTools)) return null;
    settled = true;
    try {
      fsImpl.mkdirSync(path.dirname(markerPath), { recursive: true, mode: 0o700 });
      const fd = fsImpl.openSync(markerPath, "wx", 0o600);
      try {
        fsImpl.writeSync(fd, `${JSON.stringify({ shown_at: new Date().toISOString() })}\n`);
      } finally {
        fsImpl.closeSync(fd);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return null;
    }
    return DATA_NOTICE;
  };
}
