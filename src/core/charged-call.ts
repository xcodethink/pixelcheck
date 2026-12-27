/**
 * One model call under the cost guard, from before it is sent until it is
 * paid for.
 *
 * - Before: a reached limit refuses the call. Otherwise the most the call
 *   can cost is held, so calls running at the same time cannot pass a limit
 *   together (see `CostGuard.checkBudget`).
 * - After: what it did cost is recorded and its result delivered, also when
 *   it crossed a limit. It has been paid for; throwing it away would cost
 *   the caller the answer as well as the money. The next call is refused.
 * - Whatever happens, a failure and a cancelled tool call included, what was
 *   held is given back.
 */

import { callSignal } from "./call-scope.js";
import { BudgetExceededError, getCostGuard, type PlannedCall } from "./cost-guard.js";
import { reportSpent } from "./jobs/progress.js";
import { estimateCost, noAnswerError } from "./llm.js";
import { shapedForModel } from "./model-request.js";
import { asTokenCount } from "./token-count.js";

/** The largest number of tokens the API counts for one image, on any model (checked 2026-12-26). */
const IMAGE_TOKENS = 4_784;
/**
 * What the API adds to a request with tools, beyond the definitions in it.
 * The computer toolset is one short entry that stands for 17 definitions of
 * about 4,600 tokens (checked 2026-12-27).
 */
const TOOL_USE_TOKENS = 6_000;

/** At most this many tokens in `text`: two characters of ASCII a token, two tokens for any other. */
function textTokens(text: string): number {
  let ascii = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++;
  return Math.ceil(ascii / 2) + (text.length - ascii) * 2;
}

function inputTokens(value: unknown): number {
  if (typeof value === "string") return textTokens(value);
  if (Array.isArray(value)) return value.reduce<number>((sum, v) => sum + inputTokens(v), 0);
  if (typeof value !== "object" || value === null) return value === undefined ? 0 : 1;
  // An image is counted by its size in pixels, not by its bytes.
  if ((value as { type?: unknown }).type === "image") return IMAGE_TOKENS;
  return Object.entries(value).reduce((sum, [key, v]) => sum + textTokens(key) + inputTokens(v), 0);
}

/** A request to the Messages API, as far as its cost goes. */
export interface CostedRequest {
  model: string;
  max_tokens: number;
  system?: unknown;
  messages: unknown;
  tools?: unknown;
}

/** The tokens a response says it used. */
export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
}

/** The most `request` can use: an upper estimate of its prompt, and all of `max_tokens`. */
export function mostItCanUse(request: CostedRequest): PlannedCall {
  const tools = Array.isArray(request.tools) && request.tools.length > 0 ? inputTokens(request.tools) + TOOL_USE_TOKENS : 0;
  return {
    model: request.model,
    inputTokens: inputTokens(request.system) + inputTokens(request.messages) + tools,
    outputTokens: request.max_tokens,
  };
}

/**
 * Record a call that has ended and return its cost. Crossing a limit is not
 * an error here: the guard has recorded the call before it says so, and
 * refuses the next one.
 */
export function chargeCompleted(model: string, input: number, output: number): number {
  try {
    getCostGuard().recordUsage(model, input, output);
  } catch (err) {
    if (!(err instanceof BudgetExceededError)) throw err;
  }
  const usd = estimateCost(model, input, output);
  reportSpent(usd);
  return usd;
}

/**
 * Run `work`, holding what `planned` can cost until it has ended, or until
 * the tool call it belongs to is cancelled: work that ignores the cancel
 * must not keep money from the calls after it. Throws
 * `BudgetExceededError`, without starting `work`, when a limit is reached or
 * the calls already running leave too little.
 */
export async function withBudgetHeld<T>(planned: PlannedCall, work: () => Promise<T>): Promise<T> {
  const hold = getCostGuard().checkBudget(planned);
  const release = (): void => hold?.release();
  const signal = callSignal();
  signal?.addEventListener("abort", release, { once: true });
  try {
    return await work();
  } finally {
    signal?.removeEventListener("abort", release);
    release();
  }
}

/**
 * What a response says it used. A gateway between here and the API can
 * leave a count out; the call is then taken to have used the most it could.
 */
function usageOf(response: { usage?: Partial<TokenUsage> | null }, planned: PlannedCall): TokenUsage {
  return {
    input_tokens: asTokenCount(response.usage?.input_tokens) ?? planned.inputTokens,
    output_tokens: asTokenCount(response.usage?.output_tokens) ?? planned.outputTokens,
  };
}

/**
 * Send `request`, shaped for its model, with `send` under the cost guard, and
 * charge what the response says it used. `onUsage` gets that before it is
 * recorded, for a caller whose own total must hold the call whatever happens
 * next. When no answer comes, the error says so (see `noAnswerError`).
 */
export async function chargedCall<Q extends CostedRequest, R extends { usage: TokenUsage }>(
  request: Q,
  send: (request: Q) => Promise<R>,
  onUsage?: (usage: TokenUsage) => void,
): Promise<{ response: R; usage: TokenUsage; costUsd: number }> {
  const shaped = shapedForModel(request);
  const planned = mostItCanUse(shaped);
  return withBudgetHeld(planned, async () => {
    let response: R;
    try {
      response = await send(shaped);
    } catch (err) {
      throw noAnswerError(err);
    }
    const usage = usageOf(response, planned);
    onUsage?.(usage);
    const costUsd = chargeCompleted(request.model, usage.input_tokens, usage.output_tokens);
    return { response, usage, costUsd };
  });
}
