/**
 * Judgements that wait for an answer from the AI that called PixelCheck.
 *
 * Without an API key a review takes two calls. The first captures the page
 * and returns the material; what the second needs to check and score the
 * answer is kept here, one file per judgement:
 *
 *   <home>/judgements/<id>.json          the material
 *   <home>/judgements/<id>.answer.json   the first accepted answer's result
 *
 * An id is 16 hex characters and nothing else, so it cannot name a file
 * outside the folder. A judgement can be answered for 24 hours. The first
 * accepted answer counts: its file is created only if there is none, and a
 * later answer gets the first result back. A refused answer changes nothing.
 * Files older than the retention time are deleted with the other artifacts
 * (artifacts-prune.ts).
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { defaultArtifactDir } from "../artifacts-prune.js";

/** How long a judgement can be answered. */
export const JUDGEMENT_TTL_MS = 24 * 60 * 60 * 1000;

const ID = /^[0-9a-f]{16}$/;

/** The tools whose review the caller can do. */
export type JudgementKind = "judge" | "compare" | "diagnose" | "extract";

export interface StoredJudgement<M> {
  id: string;
  kind: JudgementKind;
  created_at: string;
  expires_at: string;
  material: M;
}

/** A judgement that cannot be used: a bad id, an unknown one, an expired one. */
export class JudgementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JudgementError";
  }
}

function fileOf(id: string, suffix = ""): string {
  return path.join(defaultArtifactDir("judgements"), `${id}${suffix}.json`);
}

/** Keep `material` until it is answered. */
export function saveJudgement<M>(kind: JudgementKind, material: M, now = new Date()): StoredJudgement<M> {
  const stored: StoredJudgement<M> = {
    id: crypto.randomBytes(8).toString("hex"),
    kind,
    created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + JUDGEMENT_TTL_MS).toISOString(),
    material,
  };
  fs.mkdirSync(defaultArtifactDir("judgements"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(fileOf(stored.id), JSON.stringify(stored), { mode: 0o600, flag: "wx" });
  return stored;
}

function readJson(file: string): unknown {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  return JSON.parse(text);
}

/** The judgement `id`, whether or not it was answered or has expired. */
function read<M>(kind: JudgementKind, id: unknown): StoredJudgement<M> {
  if (typeof id !== "string" || !ID.test(id)) {
    throw new JudgementError(
      `\`judgement_id\` must be the 16 characters (0-9, a-f) that a reply with status awaiting_judgement gave.`,
    );
  }
  const stored = readJson(fileOf(id)) as StoredJudgement<M> | undefined;
  if (!stored) {
    throw new JudgementError(`There is no judgement ${id}. Call ${kind} without judgement_id to start a new one.`);
  }
  if (stored.kind !== kind) {
    throw new JudgementError(`Judgement ${id} came from ${stored.kind}: call ${stored.kind} with it, not ${kind}.`);
  }
  return stored;
}

/** The judgement `id` of the tool `kind`, while it can be answered. */
export function openJudgement<M>(kind: JudgementKind, id: unknown, now = new Date()): StoredJudgement<M> {
  const stored = read<M>(kind, id);
  if (now.getTime() >= Date.parse(stored.expires_at)) {
    throw new JudgementError(
      `Judgement ${stored.id} expired at ${stored.expires_at}: the page may have changed since. Call ${kind} without judgement_id to look at it again.`,
    );
  }
  return stored;
}

/** The result of the first accepted answer to `id`, or undefined while there is none. */
export function answeredJudgement<R>(kind: JudgementKind, id: unknown): { answered_at: string; result: R } | undefined {
  const stored = read(kind, id);
  return readJson(fileOf(stored.id, ".answer")) as { answered_at: string; result: R } | undefined;
}

/**
 * Record the result of an accepted answer. Returns false, and changes
 * nothing, when another answer was recorded first.
 */
export function recordAnswer(id: string, result: unknown, now = new Date()): boolean {
  const file = fileOf(id, ".answer");
  // Written whole under another name first, so no reader sees half of it.
  const draft = `${file}.${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(draft, JSON.stringify({ answered_at: now.toISOString(), result }), { mode: 0o600, flag: "wx" });
  try {
    fs.linkSync(draft, file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    // A file system without hard links.
    try {
      fs.copyFileSync(draft, file, fs.constants.COPYFILE_EXCL);
      return true;
    } catch (copyErr) {
      if ((copyErr as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw copyErr;
    }
  } finally {
    fs.unlinkSync(draft);
  }
}
