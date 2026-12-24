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
import { PAGE_READ_LIMIT_MS, withinReadLimit } from "./page-read-limit.js";
import { redactSensitiveInputs, shouldRedactInputs } from "./recorder.js";

const log = getLogger("screenshot");

/**
 * Per page, the masking of an earlier screenshot that ran past the limit
 * and has not put its values back yet.
 */
const unsettled = new WeakMap<object, Promise<void>>();

function trackUnsettled(page: Page, work: Promise<unknown>): void {
  const settled = work.then(
    () => undefined,
    () => undefined,
  );
  unsettled.set(page, settled);
  void settled.then(() => {
    if (unsettled.get(page) === settled) unsettled.delete(page);
  });
}

/**
 * Resolves once no earlier screenshot of `page` still holds masked fields.
 * A masking pass that ran past the limit keeps running in the page; until
 * it has put the values back, a step could type into or submit the mask,
 * and a second pass could take the mask for the value. Throws
 * `PageNotAnsweringError` if that takes longer than `limitMs`.
 */
export async function maskingSettled(page: Page, limitMs: number = PAGE_READ_LIMIT_MS): Promise<void> {
  const earlier = unsettled.get(page);
  if (earlier) await withinReadLimit(earlier, "putting back the fields an earlier screenshot masked", limitMs);
}

/**
 * `page.screenshot(options)` with sensitive fields masked for the moment it
 * takes. Masking and putting the values back each run under the page read
 * limit (`limitMs`): a page that does not answer the masking throws
 * `PageNotAnsweringError` with no screenshot taken, and its values are put
 * back if the masking finishes later. Until they are, the next masked
 * screenshot of the page and the next `act` step wait (`maskingSettled`).
 */
export async function screenshotMasked(
  page: Page,
  options: Parameters<Page["screenshot"]>[0],
  limitMs: number = PAGE_READ_LIMIT_MS,
): Promise<Buffer> {
  let pass: Awaited<ReturnType<typeof redactSensitiveInputs>> | undefined;
  if (shouldRedactInputs(undefined)) {
    await maskingSettled(page, limitMs);
    const masking = redactSensitiveInputs(page);
    try {
      pass = await withinReadLimit(masking, "masking its sensitive fields for a screenshot", limitMs);
    } catch (err) {
      trackUnsettled(page, masking.then((late) => late.restore()));
      throw err;
    }
    if (pass.unreachableFrames > 0) {
      log.warn(
        { unreachable: pass.unreachableFrames, redacted: pass.redacted },
        "input masking could not reach every frame",
      );
    }
  }
  try {
    return await page.screenshot(options);
  } finally {
    if (pass) {
      const restoring = pass.restore();
      await withinReadLimit(restoring, "putting back its masked fields", limitMs).catch((err: unknown) => {
        trackUnsettled(page, restoring);
        log.warn({ err: err instanceof Error ? err.message : String(err) }, "could not put back masked fields");
      });
    }
  }
}
