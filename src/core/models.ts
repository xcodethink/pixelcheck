/**
 * The models PixelCheck uses when the caller names none, and what models cost.
 *
 * This is the only file in `src` with a model name in it; a test fails when
 * another one appears. To move a role to a newer model, change it here, then
 * run `npm run schemas`.
 */

const OPUS = "claude-opus-5-6";
const SONNET = "claude-sonnet-5-6";
const HAIKU = "claude-haiku-5-5";

/**
 * The model Stagehand uses (natural-language steps and `extract`) when the
 * caller names none. It is older than the others because the installed
 * Stagehand (3.7) does not list the current Sonnet: change it together with
 * Stagehand's version.
 */
export const DEFAULT_STAGEHAND_MODEL = "claude-sonnet-4-6";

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

/** The parts of a model id, dated or not; undefined for an id of another form. */
function parseModelId(id: string): { family: string; major: number; minor: number | undefined } | undefined {
  const parts = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (!parts?.[1]) return undefined;
  return { family: parts[1], major: Number(parts[2]), minor: parts[3] === undefined ? undefined : Number(parts[3]) };
}

/** How to name a model to a person: "Sonnet 4.6". An id of another form is returned as it is. */
export function modelLabel(id: string): string {
  const model = parseModelId(id);
  if (!model) return id;
  const family = model.family[0]!.toUpperCase() + model.family.slice(1);
  return `${family} ${model.major}${model.minor === undefined ? "" : `.${model.minor}`}`;
}

/** Whether `id` thinks before it answers when a request says nothing about thinking (checked 2026-12-27). */
export function thinksUnasked(id: string): boolean {
  return (parseModelId(id)?.major ?? 0) >= 5;
}

/**
 * Whether `id` can use a computer only through the toolset of 2026-08-01
 * (checked 2026-12-27). The API refuses it the tool of 2025-11-24, which
 * every model before these takes.
 */
export function needsComputerToolset(id: string): boolean {
  const model = parseModelId(id);
  if (!model) return false;
  const from = model.family === "fable" || model.family === "mythos" ? 2 : 5;
  return model.major > 5 || (model.major === 5 && (model.minor ?? 0) >= from);
}

/**
 * The effort to ask of `id`. A default of PixelCheck that thinks unasked
 * runs at "low", where Anthropic says to start for requests written to run
 * without thinking, as all of these were. Undefined for any other model: one
 * that someone chose runs at its own default.
 */
export function effortFor(id: string): "low" | undefined {
  return thinksUnasked(id) && Object.values<string>(DEFAULT_MODELS).includes(id) ? "low" : undefined;
}
