/**
 * What the model calls that are running now can still cost, shared between
 * processes, so that calls of several processes cannot pass a daily limit
 * together.
 *
 * The ledger holds what was spent. This file, next to it, holds what each
 * running call was allowed to spend; a call's entry is removed when the call
 * has ended. No file means that nothing is running. The ledger keeps its
 * format, so versions that do not know this file share the daily total as
 * before. Everything here is called with the ledger's lock held.
 *
 * An entry whose process is gone belongs to a call that was cut off. What it
 * cost is not known, and the provider may have charged for all of it, so the
 * guard books the whole amount as spent. An entry runs out after an hour in
 * any case: a process number can be given to another program, and a process
 * in a container that shares the folder cannot be seen from here.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import { ownIdentity, quickState } from "./process-identity.js";
import { asTokenCount } from "./token-count.js";

const HOLDS_SCHEMA_VERSION = "1.0.0";

/** Longer than any one model call runs, its retries included. */
const HOLD_LASTS_MS = 60 * 60_000;

/** One running call: who runs it, and the most it can use. */
export interface HeldCall {
  /** The cost guard that holds it. A process can have more than one. */
  guard: string;
  pid: number;
  /** When the process started (see process-identity.ts). */
  start: string | null;
  /** The UTC day the call was sent on. */
  day: string;
  /** When the entry stops counting, in case it is never removed. */
  until: string;
  input_tokens: number;
  output_tokens: number;
  usd: number;
}

/** Where the running calls of the ledger at `ledgerPath` are kept. */
export function holdsPathFor(ledgerPath: string): string {
  const { dir, name, ext } = path.parse(ledgerPath);
  return path.join(dir, ext === ".json" ? `${name}.held.json` : `${name}${ext}.held.json`);
}

/** The entry for a call this process is about to send. */
export function newHeldCall(guard: string, now: Date, use: Pick<HeldCall, "input_tokens" | "output_tokens" | "usd">): HeldCall {
  return {
    guard,
    ...ownIdentity(),
    day: now.toISOString().slice(0, 10),
    until: new Date(now.getTime() + HOLD_LASTS_MS).toISOString(),
    ...use,
  };
}

/** An entry with every field as it should be, or null. */
function asHeldCall(value: unknown): HeldCall | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Partial<Record<keyof HeldCall, unknown>>;
  const input_tokens = asTokenCount(v.input_tokens);
  const output_tokens = asTokenCount(v.output_tokens);
  if (input_tokens === null || output_tokens === null) return null;
  if (typeof v.usd !== "number" || !Number.isFinite(v.usd) || v.usd < 0) return null;
  if (typeof v.guard !== "string" || typeof v.pid !== "number") return null;
  if (typeof v.day !== "string" || !/^\d{4}-\d\d-\d\d$/.test(v.day)) return null;
  if (typeof v.until !== "string" || !Number.isFinite(Date.parse(v.until))) return null;
  const start = typeof v.start === "string" ? v.start : null;
  return { guard: v.guard, pid: v.pid, start, day: v.day, until: v.until, input_tokens, output_tokens, usd: v.usd };
}

/**
 * The running calls on file. A file that cannot be read holds none: it says
 * nothing about past spend, and the calls of this process are known anyway.
 */
export function readHolds(filePath: string): HeldCall[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8")) as { held?: unknown } | null;
    if (!Array.isArray(parsed?.held)) return [];
    return parsed.held.map(asHeldCall).filter((call) => call !== null);
  } catch {
    return [];
  }
}

/** Replace what is on file; with no call left the file is removed. Throws when it cannot be done. */
export function writeHolds(filePath: string, held: readonly HeldCall[]): void {
  if (held.length === 0) {
    fs.rmSync(filePath, { force: true });
    return;
  }
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ schema_version: HOLDS_SCHEMA_VERSION, held }, null, 2), { encoding: "utf-8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

/**
 * Tell the calls of other guards apart: those that still count, and those
 * cut off with their process. An entry that ran out while its process
 * number is in use is in neither list: a process that is still there records
 * its own calls.
 */
export function sortHolds(held: readonly HeldCall[], guard: string, now: Date): { running: HeldCall[]; cutOff: HeldCall[] } {
  const running: HeldCall[] = [];
  const cutOff: HeldCall[] = [];
  for (const call of held) {
    if (call.guard === guard) continue;
    const state = quickState(call);
    const ranOut = Date.parse(call.until) <= now.getTime();
    if (state === "gone" || (ranOut && state === "unknown")) cutOff.push(call);
    else if (!ranOut) running.push(call);
  }
  return { running, cutOff };
}
