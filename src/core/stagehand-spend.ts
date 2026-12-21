/**
 * Stagehand's model calls under the cost guard.
 *
 * Stagehand calls the model through its own client, so none of the budget
 * checks around PixelCheck's own model calls saw it: an `act` step, and
 * every action, extraction and observation of an audit, ran even with the
 * daily cap reached, and what it spent was in no reply, budget or ledger.
 * Only the `extract` primitive counted its tokens.
 *
 * {@link meterStagehandCall} wraps one call: it checks the budget first,
 * then charges the tokens Stagehand's own counters grew by during the call.
 */

import { BudgetExceededError, getCostGuard } from "./cost-guard.js";
import { estimateCost } from "./llm.js";

/** The part of a Stagehand v3 instance that counts its tokens. */
export interface StagehandMetricsSource {
  readonly metrics: Promise<Record<string, number> | undefined>;
}

/** Prompt and completion tokens the instance has used so far; 0 when it cannot say. */
async function tokensSoFar(stagehand: StagehandMetricsSource): Promise<{ input: number; output: number }> {
  try {
    const m = await stagehand.metrics;
    return { input: m?.totalPromptTokens ?? 0, output: m?.totalCompletionTokens ?? 0 };
  } catch {
    return { input: 0, output: 0 };
  }
}

/**
 * The name the price table knows a Stagehand model by: Stagehand takes
 * `anthropic/<model>`, the table lists `<model>`.
 */
export function pricedModelName(model: string): string {
  const slash = model.lastIndexOf("/");
  return slash === -1 ? model : model.slice(slash + 1);
}

/**
 * Run one Stagehand model call (`act`, `extract` or `observe`) under the
 * cost guard.
 *
 * - Before the call, a reached run or daily cap throws
 *   {@link BudgetExceededError} and the call is not made.
 * - After it, the tokens it used are charged to the run and the daily
 *   ledger, and `onSpend` gets their cost. When the charge reaches a cap,
 *   the budget error is thrown, so a loop stops at once; when the call
 *   itself failed, its own error is thrown instead and the next check
 *   stops the loop.
 */
export async function meterStagehandCall<T>(
  stagehand: StagehandMetricsSource,
  model: string,
  run: () => Promise<T>,
  onSpend?: (usd: number) => void,
): Promise<T> {
  const guard = getCostGuard();
  guard.checkBudget();
  const priced = pricedModelName(model);
  const before = await tokensSoFar(stagehand);

  const charge = async (): Promise<void> => {
    const after = await tokensSoFar(stagehand);
    const input = Math.max(0, after.input - before.input);
    const output = Math.max(0, after.output - before.output);
    if (input === 0 && output === 0) return;
    onSpend?.(estimateCost(priced, input, output));
    guard.recordUsage(priced, input, output);
  };

  let value: T;
  try {
    value = await run();
  } catch (err) {
    try {
      await charge();
    } catch (chargeErr) {
      if (!(chargeErr instanceof BudgetExceededError)) throw chargeErr;
    }
    throw err;
  }
  await charge();
  return value;
}
