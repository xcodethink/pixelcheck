/**
 * The two calls of a review the calling AI does itself, as judge, compare,
 * diagnose and extract share them.
 *
 * The first call replies with a `JudgementRequest`: what to judge, by what,
 * and the format of the answer, with the first image. A second call with
 * `judgement_id` and `answer` replies with the tool's usual result; with
 * `judgement_id` alone it replies with another of the images. Neither opens
 * the page again, and neither calls a model.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import type { BaseMaterial, JudgementImage } from "../core/judgement/request.js";
import {
  answeredJudgement,
  JudgementError,
  openJudgement,
  recordAnswer,
  type JudgementKind,
} from "../core/judgement/store.js";
import { JudgementRequestSchema, type JudgementRequest } from "../core/result-schema.js";
import { IMAGE_TEXT_IS_DATA } from "./inline-image.js";
import { markPageText } from "./page-text.js";
import { stampedTextResult, type ToolContent, type ToolResult } from "./result.js";
import { withNotice } from "./startup.js";

/** The input-schema entries the four tools share. */
export const JUDGEMENT_ARGS = {
  judge_by: {
    type: "string",
    enum: ["auto", "caller", "model"],
    description: "`caller`: you judge. `model`: a paid model does, with ANTHROPIC_API_KEY. Default auto: the model if the key is set, else you.",
  },
  judgement_id: { type: "string", description: "From a reply with status awaiting_judgement; the page is not opened again." },
  answer: { type: "object", description: "With judgement_id: your judgment, in that reply's answer_format." },
  image_part: { type: "number", description: "With judgement_id: show this image." },
} as const;

const JUDGED_TOOLS: ReadonlySet<string> = new Set<JudgementKind>(["judge", "compare", "diagnose", "extract"]);

/**
 * Whether a call to `tool` with `args` answers a judgement, or looks at its
 * images, instead of starting one.
 */
export function isFollowUp(tool: string | undefined, args: Record<string, unknown>): boolean {
  return tool !== undefined && JUDGED_TOOLS.has(tool) && args.judgement_id !== undefined && args.judgement_id !== null;
}

/** One image of a judgement, after a line that says what it shows. */
async function imageBlocks(kind: JudgementKind, images: JudgementImage[], part: number): Promise<ToolContent[]> {
  const image = images[Math.min(Math.max(1, Math.trunc(part)), images.length) - 1]!;
  let jpeg: Buffer;
  try {
    jpeg = await fs.promises.readFile(image.path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    throw new JudgementError(`The images of this judgement were deleted. Call ${kind} without judgement_id to look at the page again.`);
  }
  const of = image.page ? ` of the ${image.page} page` : "";
  const text = `Image ${image.part} of ${image.of}: y ${image.y}-${image.y + image.height}${of}. ${IMAGE_TEXT_IS_DATA}`;
  return [
    { type: "text", text },
    { type: "image", data: jpeg.toString("base64"), mimeType: "image/jpeg" },
  ];
}

/**
 * The reply to a first call: the request, and the first image of each page
 * (or image `part`). `extract` works from the page's text, so it adds an
 * image only when asked. `PIXELCHECK_INLINE_IMAGE=0` leaves the images out
 * for a client that cannot take them; their files are named either way.
 */
export async function requestReply(request: JudgementRequest, part: unknown): Promise<ToolResult<ToolContent>> {
  const reply: ToolResult<ToolContent> = stampedTextResult("JudgementRequest", JudgementRequestSchema, markPageText(request));
  if (process.env.PIXELCHECK_INLINE_IMAGE === "0" || (request.kind === "extract" && typeof part !== "number")) return reply;
  const parts =
    typeof part === "number"
      ? [part]
      : request.images.filter((image, i, all) => i === 0 || image.page !== all[i - 1]!.page).map((image) => image.part);
  const blocks = await Promise.all(parts.map((n) => imageBlocks(request.kind, request.images, n)));
  return { ...reply, content: [...reply.content, ...blocks.flat()] };
}

/**
 * The reply to a call with `judgement_id`. `answer` makes the result of an
 * answer, throwing when it cannot be used; `reply` writes a result as the
 * tool does.
 */
export async function followUpReply<M extends BaseMaterial, R>(
  kind: JudgementKind,
  args: Record<string, unknown>,
  answer: (material: M, answer: unknown) => R | Promise<R>,
  reply: (result: R) => ToolResult,
): Promise<ToolResult<ToolContent>> {
  const id = args.judgement_id;
  if (args.answer === undefined || args.answer === null) {
    const { images } = openJudgement<M>(kind, id).material;
    return { content: await imageBlocks(kind, images, typeof args.image_part === "number" ? args.image_part : 1) };
  }
  if (!answeredJudgement<R>(kind, id)) {
    const { material, id: known } = openJudgement<M>(kind, id);
    const result = await answer(material, args.answer);
    if (recordAnswer(known, result)) return reply(result);
  }
  const first = answeredJudgement<R>(kind, id)!;
  return withNotice<ToolContent>(
    reply(first.result),
    `This judgement was answered at ${first.answered_at}. This is that result; the answer in this call was not used.`,
  );
}

/** Refuse an `answer` that does not say what it answers. */
export function refuseLoneAnswer(kind: JudgementKind, args: Record<string, unknown>): void {
  if (args.answer !== undefined && args.answer !== null) {
    throw new Error(`Invalid arguments: \`answer\` needs the \`judgement_id\` of the ${kind} reply it answers.`);
  }
}

/** A result the caller judged, as a reply holds it: without what the caller already has. */
interface CallerJudged {
  artifacts_dir: string;
  dom?: unknown;
  console?: unknown;
  diagnostics?: unknown;
}

/**
 * `result` without the page's text and measurements, which its file has.
 * The caller has seen the page and wrote the rest of the result itself.
 */
export function withoutPage<R extends CallerJudged>(result: R): R {
  const rest = { ...result };
  delete rest.diagnostics;
  if ("dom" in rest) rest.dom = null;
  if ("console" in rest) rest.console = null;
  return rest;
}

/** Where the whole result is. */
export function savedAs(result: CallerJudged, file: string): string {
  return `Saved with the page's text and measurements: ${path.join(result.artifacts_dir, file)}`;
}
