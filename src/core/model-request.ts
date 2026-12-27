/**
 * What the model a request goes to makes of it: how to shape the request,
 * and what to say of a reply without an answer.
 */

import { effortFor, thinksUnasked } from "./models.js";

/** From this answer length on, a request gives room for long thinking. */
const LONG_ANSWER_TOKENS = 1_025;
/** The longest reply the API can be asked for without streaming it. */
const LONGEST_UNSTREAMED_TOKENS = 21_333;

/**
 * `request` as its model needs it. `max_tokens` is written for the answer
 * alone, in the tokens of the models of generation 4. A later model counts
 * its thinking in the same limit, and counts about a third more tokens for
 * the same text, so with the limit unchanged a reply can stop before its
 * first word. Such a model gets room for both. A request to an earlier model
 * is returned as it is.
 */
export function shapedForModel<Q extends { model: string; max_tokens: number }>(request: Q): Q {
  if (!thinksUnasked(request.model)) return request;
  const thinking = request.max_tokens < LONG_ANSWER_TOKENS ? 1_024 : 8_000;
  const roomy = Math.min(Math.ceil(request.max_tokens * 1.35) + thinking, LONGEST_UNSTREAMED_TOKENS);
  const effort = effortFor(request.model);
  return {
    ...request,
    max_tokens: Math.max(request.max_tokens, roomy),
    ...(effort ? { output_config: { effort } } : {}),
  };
}

/** The parts of a reply that say whether it has an answer. */
interface ReplyEnd {
  content: ReadonlyArray<{ type: string }>;
  stop_reason?: string | null;
  stop_details?: unknown;
}

/**
 * Why `reply` has no answer to read, as a sentence for the person who asked;
 * undefined when it has one. A refusal comes back as a normal reply, with no
 * text or with text that breaks off, and must not be read as an answer.
 */
export function whyNoAnswer(reply: ReplyEnd): string | undefined {
  if (reply.stop_reason === "refusal") {
    const category = (reply.stop_details as { category?: unknown } | null | undefined)?.category;
    const about = typeof category === "string" && category !== "" ? ` (category: ${category})` : "";
    return `The model declined this request${about}. Asking the same again will not help; another model may answer it.`;
  }
  if (reply.stop_reason === "max_tokens" && !reply.content.some((b) => b.type === "text" || b.type === "tool_use")) {
    return "The model reached the length limit of its reply before it wrote an answer.";
  }
  return undefined;
}

/** The text of `reply`. Throws, saying why, when it has no answer. */
export function answerText(reply: ReplyEnd): string {
  const reason = whyNoAnswer(reply);
  if (reason) throw new Error(reason);
  return reply.content.flatMap((b) => (b.type === "text" ? [(b as { type: string; text: string }).text] : [])).join("\n");
}
