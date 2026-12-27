/**
 * Writes what a session's record holds to a folder of its own, for whoever
 * writes the document about the site, and for whoever checks it:
 *
 *   evidence.md            the same as evidence.json, to read
 *   evidence.json          pages with their level, actions, calls
 *   screenshots/s3.png …   the picture of each step
 *   document-template.md   to write the document from
 *
 * An AI that has just read a web page may choose the folder. So it can only
 * be a new one, in the project whatever links its path has, or one PixelCheck
 * names itself in its own home. It appears complete or not at all.
 */
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { throwIfCallCancelled } from "../call-scope.js";
import { pixelcheckHome } from "../home-dir.js";
import { entryAt, projectFolder, realOrGiven, refusedPlace } from "../project-folder.js";
import { SessionArgumentError } from "../session/errors.js";
import { getPackageVersion } from "../version.js";
import { COVERAGE_LEVELS, coverageOf, type CoverageLevel, type PageCoverage } from "./coverage.js";
import { DOCUMENT_TEMPLATE, evidenceMarkdown } from "./markdown.js";
import type { EvidenceStep, NetworkCall, Picture, RecordedEvidence, SessionEvidence } from "./record.js";

/** The export cannot be written as asked; the message says what to change. */
export class ExportError extends SessionArgumentError {
  constructor(message: string) {
    super(message);
    this.name = "ExportError";
  }
}

/** A page as the export has it. `level` is worked out from the record: see coverage.ts. */
export interface ExportedPage extends Omit<PageCoverage, "pictures"> {
  screenshots: string[];
}

/** The content of `evidence.json`. */
export interface EvidenceData {
  format: "pixelcheck-evidence/1";
  made_by: string;
  session: string;
  exported_at: string;
  first_call_at: string;
  last_call_at: string;
  /** How many pages there are of each level. */
  counts: Record<CoverageLevel, number>;
  pages: ExportedPage[];
  not_covered: Array<{ address: string; level: CoverageLevel; reason: string; detail?: string }>;
  other_sites: Array<{ site: string; links: number }>;
  network_calls: NetworkCall[];
  actions: Array<{
    id: string;
    at: string;
    tool: "see" | "act";
    did: string[];
    status: "ok" | "error";
    error?: string;
    page?: string;
    screenshots: string[];
    console_errors: number;
    failed_requests: number;
    simulated?: true;
  }>;
  interruptions: string[];
  /** What the limits of the record kept out. */
  left_out: { steps: number; links: number; requests: number };
}

/** What was exported, for the reply. */
export interface Exported {
  session: string;
  folder: string;
  steps: number;
  pages: Record<CoverageLevel, number>;
  screenshots: number;
  network_calls: number;
}

/** Where the export goes. Throws an {@link ExportError} that says what to change. */
function placeFor(session: string, folder: string | undefined, now: Date): string {
  if (folder === undefined) {
    const name = `${session}-${now.toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;
    return path.join(realOrGiven(pixelcheckHome()), "exports", name);
  }
  const refuse = (why: string): never => {
    throw new ExportError(`${JSON.stringify(folder)} cannot be used for the export: ${why}.`);
  };
  const project = projectFolder();
  if (project === undefined) {
    throw new ExportError(
      `PixelCheck was started in ${realOrGiven(process.cwd())}, not in a project, so it cannot write to \`folder\`. Leave it out: the export then goes to PixelCheck's own folder.`,
    );
  }
  if (/[\p{Cc}\p{Cf}]/u.test(folder)) return refuse("it has control characters in it");
  const full = path.resolve(project, folder);
  if (full !== project && entryAt(full)) return refuse("it is already there. Name a new folder");
  const refused = refusedPlace(project, full);
  if (refused?.why === "outside") return refuse(`it is not in ${project}. Name a new folder in it, or leave \`folder\` out`);
  if (refused?.why === "not_its_own") return refuse("that is not a place for files of the project");
  if (refused?.why === "below_a_file") return refuse(`${refused.file} is a file, not a folder`);
  return full;
}

/** The pictures of the record that are still what they were, each read once. */
async function readPictures(steps: readonly EvidenceStep[]): Promise<Map<string, Buffer>> {
  const read = new Map<string, Buffer>();
  for (const { file, sha256 } of steps.flatMap(picturesOf)) {
    throwIfCallCancelled();
    if (read.has(sha256)) continue;
    const content = await fs.promises.readFile(file).catch(() => undefined);
    if (content && createHash("sha256").update(content).digest("hex") === sha256) read.set(sha256, content);
  }
  return read;
}

const picturesOf = (step: EvidenceStep): Picture[] => [...(step.capture ? [step.capture] : []), ...step.more];

/** The value a control had is no part of what the page is. */
const withoutValues = (summary: string): string => summary.replace(/^(<.*?) value="(?:[^"\\]|\\.)*"/gm, "$1");

/** `value` with `mask` applied to every text in it. */
function masked<T>(value: T, mask: (text: string) => string): T {
  if (typeof value === "string") return mask(value) as T;
  if (Array.isArray(value)) return value.map((v) => masked(v, mask)) as T;
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, masked(v, mask)])) as T;
}

/** Everything the export says. `names` gives the name of each picture in it. */
function dataOf(evidence: RecordedEvidence, names: ReadonlyMap<string, string>, now: Date): EvidenceData {
  const { steps } = evidence;
  const { pages, other_sites } = coverageOf(evidence, ({ sha256 }) => names.has(sha256));
  const shown = (pictures: readonly Picture[]): string[] => [...new Set(pictures.flatMap(({ sha256 }) => names.get(sha256) ?? []))];
  return {
    format: "pixelcheck-evidence/1",
    made_by: `pixelcheck ${getPackageVersion()}`,
    session: evidence.session,
    exported_at: now.toISOString(),
    first_call_at: steps[0]!.at,
    last_call_at: steps.at(-1)!.at,
    counts: Object.fromEntries(COVERAGE_LEVELS.map((level) => [level, pages.filter((p) => p.level === level).length])) as Record<CoverageLevel, number>,
    pages: pages.map(({ pictures, summary, ...page }) => ({
      ...page,
      ...(summary !== undefined ? { summary: withoutValues(summary) } : {}),
      screenshots: shown(pictures),
    })),
    not_covered: pages.flatMap(({ address, level, not_covered }) => (not_covered ? [{ address, level, ...not_covered }] : [])),
    other_sites,
    network_calls: [...evidence.requests],
    actions: steps.map((step) => ({
      id: step.id,
      at: step.at,
      tool: step.tool,
      did: step.did,
      status: step.status,
      ...(step.error !== undefined ? { error: step.error } : {}),
      ...(step.page !== undefined ? { page: step.page } : {}),
      screenshots: shown(picturesOf(step)),
      console_errors: step.console_errors.length,
      failed_requests: step.failed_requests,
      ...(step.simulated ? { simulated: true as const } : {}),
    })),
    interruptions: [...evidence.interruptions],
    left_out: evidence.left_out,
  };
}

/** Name each picture after the step it is of: `s3.png`, `s3-2.png`. */
function pictureNames(steps: readonly EvidenceStep[], read: ReadonlyMap<string, Buffer>): Map<string, string> {
  const names = new Map<string, string>();
  for (const step of steps) {
    let n = 0;
    for (const { sha256, file } of picturesOf(step)) {
      if (!read.has(sha256) || names.has(sha256)) continue;
      n++;
      names.set(sha256, `screenshots/${step.id}${n > 1 ? `-${n}` : ""}${path.extname(file) || ".png"}`);
    }
  }
  return names;
}

/** Export what is recorded of a session to `folder`, or to a new one in PixelCheck's home. */
export async function exportEvidence(evidence: SessionEvidence, folder?: string, now = new Date()): Promise<Exported> {
  if (evidence.steps.length === 0) throw new ExportError(`Session ${evidence.session} has no finished call yet, so there is nothing to export.`);
  const place = placeFor(evidence.session, folder, now);
  const recorded = evidence.snapshot();
  const pictures = await readPictures(recorded.steps);
  const names = pictureNames(recorded.steps, pictures);
  const data = masked(dataOf(recorded, names, now), evidence.mask());

  const mode = folder === undefined ? { mode: 0o700 } : {};
  fs.mkdirSync(path.dirname(place), { recursive: true, ...mode });
  const draft = path.join(path.dirname(place), `.${path.basename(place)}.${randomBytes(6).toString("hex")}.tmp`);
  // The folder above may have been made just now, or changed since.
  if (folder !== undefined) placeFor(evidence.session, folder, now);
  try {
    fs.mkdirSync(path.join(draft, "screenshots"), { recursive: true, ...mode });
    const write = async (name: string, content: string | Buffer): Promise<void> => {
      throwIfCallCancelled();
      await fs.promises.writeFile(path.join(draft, name), content, { flag: "wx" });
    };
    for (const [sha256, name] of names) await write(name, pictures.get(sha256)!);
    await write("evidence.json", `${JSON.stringify(data, null, 2)}\n`);
    await write("evidence.md", evidenceMarkdown(data));
    await write("document-template.md", DOCUMENT_TEMPLATE);
    if (folder !== undefined) placeFor(evidence.session, folder, now);
    fs.renameSync(draft, place);
  } catch (err) {
    fs.rmSync(draft, { recursive: true, force: true });
    throw err;
  }
  return {
    session: evidence.session,
    folder: place,
    steps: data.actions.length,
    pages: data.counts,
    screenshots: names.size,
    network_calls: data.network_calls.length,
  };
}
