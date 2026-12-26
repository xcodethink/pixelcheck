/**
 * What a review tool returns when the AI that called it does the judging:
 * the page, the images, what to judge by, and the format of the answer.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import { screenshotParts } from "../image.js";
import { RESULT_SCHEMA_VERSION, type JudgeCriterionSpec, type JudgementRequest } from "../result-schema.js";
import { mayAnswerCannotTell } from "./answer.js";
import { saveJudgement, type JudgementKind } from "./store.js";

/** The `model` of a result the calling AI judged. */
export const CALLER_MODEL = "caller";

/**
 * Who judges: the AI that called the tool, or a vision model PixelCheck
 * pays for. The call's `judge_by` decides, then `PIXELCHECK_JUDGE_BY`; with
 * neither, a model when there is a key and the caller when there is none.
 */
export function whoJudges(judgeBy: unknown): "caller" | "model" {
  for (const choice of [judgeBy, process.env.PIXELCHECK_JUDGE_BY]) {
    if (choice === "caller" || choice === "model") return choice;
  }
  return process.env.ANTHROPIC_API_KEY ? "model" : "caller";
}

/**
 * The largest image a reply holds, in bytes. Claude Code passed images of
 * twice this size on whole.
 */
export const REPLY_IMAGE_MAX_BYTES = 1_000_000;

export type JudgementImage = JudgementRequest["images"][number];

/**
 * Cut the screenshot `png` into images a model can read, at full size from
 * top to bottom, and write them to `dir`. `page` names one of two pages.
 */
export async function writeImageParts(png: Buffer, dir: string, page?: "first" | "second"): Promise<JudgementImage[]> {
  const { parts } = await screenshotParts(png, REPLY_IMAGE_MAX_BYTES);
  return Promise.all(
    parts.map(async (p, i) => {
      const file = path.join(dir, `${page ?? "image"}-part-${i + 1}.jpg`);
      await fs.promises.writeFile(file, p.jpeg, { mode: 0o600 });
      return { part: i + 1, of: parts.length, ...(page ? { page } : {}), path: file, y: p.y, height: p.rows };
    }),
  );
}

/** Number the images of several pages in one sequence, so that `image_part` names one image. */
export function numbered(images: JudgementImage[]): JudgementImage[] {
  return images.map((image, i) => ({ ...image, part: i + 1, of: images.length }));
}

/** What every judgement keeps: enough to show its images again. */
export interface BaseMaterial {
  images: JudgementImage[];
}

/** The fields of a request that differ between the tools. */
type Particulars = Omit<
  JudgementRequest,
  "schema_version" | "schema" | "status" | "judgement_id" | "kind" | "criteria" | "expires_at" | "images" | "cost_usd"
>;

/** Keep `material` and return the request for it. */
export function requestJudgement<M extends BaseMaterial>(
  kind: JudgementKind,
  material: M,
  criteria: JudgeCriterionSpec[],
  particulars: Particulars,
): JudgementRequest {
  const stored = saveJudgement(kind, material);
  const { how_to_answer, answer_format, ...rest } = particulars;
  return {
    schema_version: RESULT_SCHEMA_VERSION,
    schema: "JudgementRequest",
    status: "awaiting_judgement",
    judgement_id: stored.id,
    kind,
    how_to_answer,
    criteria: criteria.map((c) => ({
      id: c.id,
      label: c.label,
      description: c.description,
      may_answer_cannot_tell: mayAnswerCannotTell(c),
    })),
    images: material.images,
    answer_format,
    expires_at: stored.expires_at,
    ...rest,
    cost_usd: 0,
  };
}

/** How to see the rest of the images, for `how_to_answer`. */
export function lookAtImages(kind: JudgementKind, images: JudgementImage[]): string {
  return images.length > 1
    ? `Look at all ${images.length} images: open their files, or call ${kind} with this judgement_id and image_part.`
    : "Look at the image.";
}

/** The rules for reading a page every review shares. */
export const READING_RULES =
  "Report only what you can see. Quote text exactly as it is shown, and say so where it is too small to read.";

/** How to send the answer, for `how_to_answer`. */
export function sendAnswer(kind: JudgementKind, gives: string): string {
  return `Then call ${kind} with judgement_id and answer, shaped like answer_format, ${gives}. Or tell your user what you found.`;
}
