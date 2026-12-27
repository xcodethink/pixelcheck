import Anthropic from "@anthropic-ai/sdk";
import { APIConnectionError, APIConnectionTimeoutError } from "@anthropic-ai/sdk/core/error";
import { callScopedFetch, isCallCancelled } from "./call-scope.js";
import { chargedCall } from "./charged-call.js";
import { getLogger } from "./logger.js";
import { answerText, whyNoAnswer } from "./model-request.js";
import { MODEL_PRICES } from "./models.js";
import { asTokenCount } from "./token-count.js";

let client: Anthropic | null = null;

/**
 * Per-request timeout for Anthropic calls. The SDK default is 10 minutes, so a
 * black-holed connection stalls the whole agent loop for that long before it
 * even retries — the loop has no other wall-clock guard. Bound it to a
 * configurable default (120s) so a hung request fails fast and the run can
 * proceed/abort instead of wedging.
 */
export function llmTimeoutMs(): number {
  const raw = Number(process.env.PIXELCHECK_LLM_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 120_000;
}

/**
 * How many times the client retries a failed or timed-out request, so one
 * request may take this many attempts plus one, each up to `llmTimeoutMs()`.
 */
export const LLM_MAX_RETRIES = 2;

/** Failures from before a connection was there: the service got nothing. */
const NEVER_CONNECTED = /^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ENETDOWN|CERT_\w+|\w*SELF_SIGNED\w*|UNABLE_TO_\w+|ERR_TLS_\w+)$/;

/** The error at the bottom of `err`, where Node says what went wrong with the connection. */
function rootCause(err: Error): Error & { code?: unknown } {
  let root = err;
  while (root.cause instanceof Error) root = root.cause;
  return root;
}

/**
 * What a model call that got no answer is reported as. The client says only
 * "Connection error." or "Request timed out."; this says what to check, and
 * when the service may have charged for a request PixelCheck saw no answer
 * to. Its cost is unknown, so it is not in any total. Any other failure, and
 * one of a call that was cancelled, is returned as it is.
 */
export function noAnswerError(err: unknown): unknown {
  if (!(err instanceof APIConnectionError) || isCallCancelled()) return err;
  const root = rootCause(err);
  const unknownCost = "The service may have charged for the request; that is not counted here.";
  const summary =
    err instanceof APIConnectionTimeoutError
      ? // Also a connection that was never made, which the client gives up on sooner and reports the same.
        `The Anthropic API gave no answer in time, in ${LLM_MAX_RETRIES + 1} tries of up to ${llmTimeoutMs() / 1000} s. Check the network, or raise PIXELCHECK_LLM_TIMEOUT_MS. ${unknownCost}`
      : typeof root.code === "string" && NEVER_CONNECTED.test(root.code)
        ? "The Anthropic API could not be reached, so there is no answer. Check the network, the proxy and ANTHROPIC_BASE_URL, then retry."
        : `The connection to the Anthropic API broke before the answer came. Retry once. ${unknownCost}`;
  return new Error(`${summary}\nDetail: ${root.message || String(root.code ?? err.message)}`, { cause: err });
}

/** The message `getAnthropicClient` throws when no key is configured. */
export const MISSING_API_KEY_MESSAGE = "ANTHROPIC_API_KEY not set";

/** True when `err` is the "no API key configured" failure. Matched by
 *  message so a test seam that throws the same error is recognised too. */
export function isMissingApiKeyError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message === MISSING_API_KEY_MESSAGE;
}

export function getAnthropicClient(): Anthropic {
  if (!client) {
    const key = process.env.ANTHROPIC_API_KEY;
    if (!key) {
      throw new Error(MISSING_API_KEY_MESSAGE);
    }
    client = new Anthropic({
      apiKey: key,
      timeout: llmTimeoutMs(),
      maxRetries: LLM_MAX_RETRIES,
      // Inside a tool call, a cancel aborts the request in flight and
      // stops any later one from starting (see call-scope.ts).
      fetch: callScopedFetch,
    });
  }
  return client;
}

export interface VisionImage {
  base64: string;
  mediaType: "image/png" | "image/jpeg" | "image/webp";
  /** Optional human label that's prepended in the prompt before this image */
  label?: string;
}

export interface VisionRequest {
  model: string;
  systemPrompt?: string;
  userPrompt: string;
  /** Single-image legacy field */
  imageBase64?: string;
  imageMediaType?: "image/png" | "image/jpeg" | "image/webp";
  /** Multi-image input. If both imageBase64 and images are set, images wins. */
  images?: VisionImage[];
  maxTokens?: number;
}

export interface VisionResponse {
  /** The model's answer; empty when `noAnswer` is set. */
  text: string;
  /** Why there is no answer, as a sentence: the model declined, or ran out of room. */
  noAnswer?: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

/**
 * Send one or more images + prompt to Claude vision.
 *
 * Pricing: see MODEL_PRICES in ./models.ts (USD per million tokens).
 */
export async function callVision(req: VisionRequest): Promise<VisionResponse> {
  const c = getAnthropicClient();

  const images: VisionImage[] =
    req.images && req.images.length > 0
      ? req.images
      : req.imageBase64
        ? [
            {
              base64: req.imageBase64,
              mediaType: req.imageMediaType ?? "image/png",
            },
          ]
        : [];

  if (images.length === 0) {
    throw new Error("callVision requires at least one image");
  }

  const content: Anthropic.Messages.ContentBlockParam[] = [];
  for (const img of images) {
    if (img.label) {
      content.push({ type: "text", text: img.label });
    }
    content.push({
      type: "image",
      source: {
        type: "base64",
        media_type: img.mediaType,
        data: img.base64,
      },
    });
  }
  content.push({ type: "text", text: req.userPrompt });

  const { response, usage, costUsd } = await chargedCall(
    {
      model: req.model,
      max_tokens: req.maxTokens ?? 2048,
      system: req.systemPrompt,
      messages: [{ role: "user" as const, content }],
    },
    (request) => c.messages.create(request),
  );

  const noAnswer = whyNoAnswer(response);
  return {
    text: noAnswer ? "" : answerText(response),
    ...(noAnswer ? { noAnswer } : {}),
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    costUsd,
  };
}

const LONG_PROMPT_TOKENS = 100_000;

// The rate charged for a model id that is not in MODEL_PRICES. Under-counting an
// unknown or mistyped model would quietly weaken every budget cap, so the
// fallback errs high. It is a fixed figure, not the dearest entry in the
// table, so that a price cut in the table never lowers it. $15 / $75 is at
// or above the published rate of every model listed when the table was
// checked.
export const UNPRICED_MODEL_RATE = { in: 15, out: 75 } as const;

/**
 * Models already reported as unpriced, so the warning fires once per model
 * rather than once per call.
 */
const warnedUnpricedModels = new Set<string>();

/** Test seam: the warn-once state is process-global otherwise. */
export function _resetUnpricedWarningsForTests(): void {
  warnedUnpricedModels.clear();
}

/** Test seam: the model ids the price table covers. */
export function _pricedModelIdsForTests(): string[] {
  return Object.keys(MODEL_PRICES);
}

/** What a call costs in USD: always a number. A token count that is not one counts as 0. */
export function estimateCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
): number {
  // Not a plain look-up: `constructor` and `__proto__` are found in every object.
  const known = Object.hasOwn(MODEL_PRICES, model) ? MODEL_PRICES[model] : undefined;
  const input = asTokenCount(inputTokens) ?? 0;
  const output = asTokenCount(outputTokens) ?? 0;
  if (!known && !warnedUnpricedModels.has(model)) {
    warnedUnpricedModels.add(model);
    // The fallback direction is deliberate and stays — under-counting an
    // unknown model would quietly weaken every budget cap. But silently
    // charging the fallback rate is its own problem: a model released after
    // the table was checked is billed several times over and can trip the
    // budget early, with nothing on screen to explain why the audit stopped.
    //
    // Measured while comparing critic calibration across models: the same five
    // fixtures reported $0.09 on a priced model and $0.47 on an unpriced one,
    // a difference that was entirely this fallback and not the model.
    getLogger("llm").warn(
      { model, fallbackRateUsdPerMTokIn: UNPRICED_MODEL_RATE.in },
      "no price for this model in PixelCheck's table; estimating at $15 input / $75 output " +
        "per million tokens, at or above every published rate. " +
        "Spend figures and budget limits will over-count until its price is added.",
    );
  }
  const p =
    known?.longPrompt && input > LONG_PROMPT_TOKENS
      ? known.longPrompt
      : (known ?? UNPRICED_MODEL_RATE);
  return (input * p.in + output * p.out) / 1_000_000;
}

/**
 * Extract a JSON object from text that may include code fences or prose.
 * Falls back to a "best-effort" close-the-braces repair for truncated output
 * (e.g. when max_tokens cuts the model off mid-array).
 * Throws if nothing salvageable.
 */
export function extractJson<T = unknown>(text: string): T {
  // Try fenced first
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced && fenced[1]) {
    try {
      return JSON.parse(fenced[1]) as T;
    } catch {
      // try repair
      const repaired = repairTruncatedJson(fenced[1]);
      if (repaired !== null) {
        try {
          return JSON.parse(repaired) as T;
        } catch {
          // fall through
        }
      }
    }
  }

  // Try to find first { ... } balanced
  const start = text.indexOf("{");
  if (start >= 0) {
    let depth = 0;
    let inStr = false;
    let escape = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (ch === '"') {
        inStr = !inStr;
        continue;
      }
      if (inStr) continue;
      if (ch === "{") depth++;
      if (ch === "}") {
        depth--;
        if (depth === 0) {
          const candidate = text.slice(start, i + 1);
          try {
            return JSON.parse(candidate) as T;
          } catch {
            break;
          }
        }
      }
    }

    // If we got here, the brace stack never closed — try repair on the rest
    const tail = text.slice(start);
    const repaired = repairTruncatedJson(tail);
    if (repaired !== null) {
      try {
        return JSON.parse(repaired) as T;
      } catch {
        // fall through
      }
    }
  }

  throw new Error(`No valid JSON found in response: ${text.slice(0, 200)}...`);
}

/**
 * Best-effort repair for JSON output that was truncated mid-stream.
 * Strategy:
 *   1. Find the last fully-formed value (string, number, boolean, object, array)
 *   2. Drop everything after it
 *   3. Close any open arrays / objects with matching brackets
 *
 * Returns repaired string or null if unrecoverable.
 */
function repairTruncatedJson(input: string): string | null {
  // Walk forward, tracking the bracket stack and the position of the last
  // "complete" structural element.
  const stack: Array<"{" | "["> = [];
  let inStr = false;
  let escape = false;
  let lastSafeEnd = -1;
  // True while scanning an unterminated bare value (number / true / false /
  // null). We do NOT advance lastSafeEnd over its characters: a bare value
  // is only trustworthy once a delimiter proves it's complete. A number cut
  // mid-digit (e.g. `123` of `12345`) would otherwise close into
  // structurally-valid-but-WRONG JSON that silently "passes".
  let inBareValue = false;
  // lastSafeEnd as it stood just before the most recently-closed string. A
  // closing quote optimistically marks a safe end (good for a string VALUE),
  // but if the very next structural char is `:` the string was actually a
  // KEY — `{"k"` is not resumable — so we roll lastSafeEnd back to here.
  let safeEndBeforeString = -1;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\") {
      escape = true;
      continue;
    }
    if (ch === '"') {
      // A string starts/ends here — any pending bare value is terminated by
      // it and is therefore complete up to this point.
      if (inBareValue) {
        lastSafeEnd = i;
        inBareValue = false;
      }
      inStr = !inStr;
      if (!inStr) {
        // String just closed — remember where we'd fall back to if this
        // turns out to be a key (see the `:` handler below).
        safeEndBeforeString = lastSafeEnd;
        lastSafeEnd = i + 1;
      }
      continue;
    }
    if (inStr) continue;

    // A delimiter terminates (and thus confirms) a pending bare value: the
    // value occupies [start, i); the delimiter at i is excluded.
    const isStructural =
      ch === "{" ||
      ch === "[" ||
      ch === "}" ||
      ch === "]" ||
      ch === "," ||
      ch === ":";
    if (inBareValue && (isStructural || /\s/.test(ch ?? ""))) {
      lastSafeEnd = i;
      inBareValue = false;
    }

    if (ch === "{" || ch === "[") {
      stack.push(ch);
    } else if (ch === "}") {
      if (stack[stack.length - 1] === "{") {
        stack.pop();
        lastSafeEnd = i + 1;
      }
    } else if (ch === "]") {
      if (stack[stack.length - 1] === "[") {
        stack.pop();
        lastSafeEnd = i + 1;
      }
    } else if (ch === ":") {
      // The string immediately before this colon was a KEY, not a value, so
      // its closing quote should not have counted as a safe end (`{"k"` is
      // not resumable). Roll back to before that key.
      lastSafeEnd = safeEndBeforeString;
    } else if (ch === "," || /\s/.test(ch ?? "")) {
      // structural punctuation — don't update lastSafeEnd
    } else {
      // First char of a bare value (number, true, false, null). Provisional
      // only — lastSafeEnd stays put until a delimiter terminates the token.
      inBareValue = true;
    }
  }

  // An unterminated bare value at end-of-input is dropped: lastSafeEnd was
  // never advanced over it, so we fall back to the last delimiter-confirmed
  // position.
  if (lastSafeEnd <= 0) return null;

  // Trim to last safe end, then strip any trailing partial element after a comma
  let truncated = input.slice(0, lastSafeEnd);
  // If the truncation ended with a partial number/identifier, walk back to last , or [ or {
  // (lastSafeEnd accounting above already handles strings and full structural values)

  // Drop trailing commas
  truncated = truncated.replace(/,\s*$/, "");

  // Re-walk the stack on the truncated portion to count what's still open
  const closeStack: string[] = [];
  let inStr2 = false;
  let escape2 = false;
  for (let i = 0; i < truncated.length; i++) {
    const ch = truncated[i];
    if (escape2) {
      escape2 = false;
      continue;
    }
    if (ch === "\\") {
      escape2 = true;
      continue;
    }
    if (ch === '"') {
      inStr2 = !inStr2;
      continue;
    }
    if (inStr2) continue;
    if (ch === "{") closeStack.push("}");
    else if (ch === "[") closeStack.push("]");
    else if (ch === "}" || ch === "]") closeStack.pop();
  }

  if (inStr2) {
    // we're inside an unterminated string — close it and the structure
    truncated += '"';
  }
  // Close all open structures in reverse
  while (closeStack.length > 0) {
    truncated += closeStack.pop();
  }
  return truncated;
}
