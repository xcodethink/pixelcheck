/**
 * A screenshot with sensitive fields masked, for the tools that take one
 * outside the audit recorder.
 *
 * The audit recorder masks password, token, card and similar fields before
 * each screenshot and restores them right after. `see`, `act`, `extract`
 * (and `judge`, `compare` and `diagnose` through `see`) took theirs
 * straight from the page, so a typed or prefilled secret was in the saved
 * file and in the image sent to the model, though the page summary of the
 * same call masked it. They now go through here: the same masking pass,
 * the screenshot, then the values put back before anything else runs on
 * the page. AUDIT_REDACT_INPUTS=0 turns it off, as for audits.
 */
import type { Page } from "playwright";

import { getLogger } from "./logger.js";
import { takeMaskingTurn } from "./masking-turn.js";
import { PAGE_READ_LIMIT_MS, withinReadLimit } from "./page-read-limit.js";
import { redactSensitiveInputs, shouldRedactInputs } from "./recorder.js";
import { withoutFontWait } from "./unfinished-page.js";

const log = getLogger("screenshot");

export { maskingSettled } from "./masking-turn.js";

/** `page.screenshot(options)` with sensitive fields masked for the moment it takes: see {@link captureMasked}. */
export async function screenshotMasked(
  page: Page,
  options: Parameters<Page["screenshot"]>[0],
  limitMs: number = PAGE_READ_LIMIT_MS,
  turnLimitMs: number = limitMs,
): Promise<Buffer> {
  return captureMasked(page, () => page.screenshot(options), limitMs, turnLimitMs);
}

/**
 * What `capture` returns, taken with the page's sensitive fields masked.
 * The pass has the page to itself from masking until its values are
 * back (`takeMaskingTurn`), so it waits for any other pass on the page
 * first. Masking and putting the values back each run under the page read
 * limit (`limitMs`): a page that does not answer the masking throws
 * `PageNotAnsweringError` with no screenshot taken, and its values are put
 * back if the masking finishes later. Until they are, the page stays held,
 * and the next masked screenshot of it and the next `act` step wait.
 * Waiting for another pass to let go of the page is limited by
 * `turnLimitMs`, `limitMs` unless given.
 */
export async function captureMasked(
  page: Page,
  capture: () => Promise<Buffer>,
  limitMs: number = PAGE_READ_LIMIT_MS,
  turnLimitMs: number = limitMs,
): Promise<Buffer> {
  const shoot = (): Promise<Buffer> => withoutFontWait(page, capture);
  if (!shouldRedactInputs(undefined)) return shoot();
  const release = await takeMaskingTurn(page, turnLimitMs);
  const masking = redactSensitiveInputs(page);
  let pass: Awaited<typeof masking>;
  try {
    pass = await withinReadLimit(masking, "masking its sensitive fields for a screenshot", limitMs);
  } catch (err) {
    // The masking may still finish in the page: its values go back then,
    // and the page is held until they have.
    void masking.then((late) => late.restore()).then(release, release);
    throw err;
  }
  if (pass.unreachableFrames > 0) {
    log.warn({ unreachable: pass.unreachableFrames, redacted: pass.redacted }, "input masking could not reach every frame");
  }
  try {
    return await shoot();
  } finally {
    const restoring = pass.restore();
    void restoring.then(release, release);
    await withinReadLimit(restoring, "putting back its masked fields", limitMs).catch((err: unknown) => {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, "could not put back masked fields");
    });
  }
}
