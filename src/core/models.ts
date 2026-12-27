/**
 * The models PixelCheck uses when the caller names none, and what models cost.
 *
 * This is the only file in `src` with a model name in it; a test fails when
 * another one appears. To move a role to a newer model, change it here, then
 * run `npm run schemas`.
 */

const OPUS = "claude-opus-4-6";
const SONNET = "claude-sonnet-4-6";
const HAIKU = "claude-haiku-4-5-20251001";

/** The model Stagehand uses (natural-language steps and `extract`) when the caller names none. */
export const DEFAULT_STAGEHAND_MODEL = SONNET;

/** The default model of each role, under the names the project configuration uses in `models:`. */
export const DEFAULT_MODELS = {
  /** Natural-language browser actions, which go through Stagehand, and short computer-use runs. */
  default: DEFAULT_STAGEHAND_MODEL,
  /** Everything that looks at a page and judges, scores, compares, answers or diagnoses. */
  critic: SONNET,
  /** Computer use on the steps marked as critical. */
  computer_use: OPUS,
  /** Initial autonomous plan generation. */
  planner: OPUS,
  /** Per-action navigator decisions (strong/fallback tier). */
  navigator: SONNET,
  /** Plan revisions (cheaper than the initial plan). */
  replan: SONNET,
  /** Economy-tier navigator, and short rewrites of a failed instruction. */
  navigator_economy: HAIKU,
} as const;

/** What a model costs, in USD per million tokens. */
export interface ModelRate {
  in: number;
  out: number;
  /**
   * Rate for a request whose prompt is over 100,000 tokens, for models
   * priced by prompt length. Tokens summed over several requests can only
   * be larger than any one of them, so a summed count may be billed at
   * this rate when no single request was: an over-count, never an
   * under-count.
   */
  longPrompt?: { in: number; out: number };
}

// USD per million tokens, as Anthropic publishes them (checked 2026-12-27):
// every model on the price list that is not retired. A dated id and its
// alias are separate keys because the API accepts both.
export const MODEL_PRICES: Readonly<Record<string, ModelRate>> = {
  "claude-fable-5-2": { in: 8, out: 40 },
  "claude-mythos-5-2": { in: 8, out: 40 },
  "claude-fable-5-1": { in: 10, out: 50 },
  "claude-mythos-5-1": { in: 10, out: 50 },
  "claude-fable-5": { in: 10, out: 50 },
  "claude-mythos-5": { in: 10, out: 50 },
  "claude-opus-5-6": { in: 4, out: 20 },
  "claude-opus-5-5": { in: 4, out: 20 },
  "claude-opus-5": { in: 5, out: 25 },
  "claude-opus-4-8": { in: 5, out: 25 },
  "claude-opus-4-7": { in: 5, out: 25 },
  "claude-opus-4-6": { in: 5, out: 25 },
  "claude-opus-4-5": { in: 5, out: 25 },
  "claude-opus-4-5-20251101": { in: 5, out: 25 },
  "claude-sonnet-5-6": { in: 2, out: 10 },
  "claude-sonnet-5-5": { in: 2, out: 10 },
  "claude-sonnet-5": { in: 2, out: 10 },
  "claude-sonnet-4-6": { in: 3, out: 15 },
  "claude-haiku-5-5": {
    in: 0.1,
    out: 0.5,
    longPrompt: { in: 0.5, out: 2.5 },
  },
  "claude-haiku-4-5": { in: 1, out: 5 },
  "claude-haiku-4-5-20251001": { in: 1, out: 5 },
};

/** How to name a model to a person: "Sonnet 4.6". An id of another form is returned as it is. */
export function modelLabel(id: string): string {
  const parts = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (!parts?.[1]) return id;
  const family = parts[1][0]!.toUpperCase() + parts[1].slice(1);
  return `${family} ${parts[2]}${parts[3] ? `.${parts[3]}` : ""}`;
}
