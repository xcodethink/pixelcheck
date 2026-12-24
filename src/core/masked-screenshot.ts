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
 * `page.screenshot(options)` with sensitive fields masked for the moment it
 * takes. Masking and putting the values back each run under the page read
 * limit (`limitMs`): a page that does not answer the masking throws
 * `PageNotAnsweringError` with no screenshot taken, and its values are put
 * back if the masking finishes later, so no step after it types or submits
 * the mask.
 */
export async function screenshotMasked(
  page: Page,
  options: Parameters<Page["screenshot"]>[0],
  limitMs: number = PAGE_READ_LIMIT_MS,
): Promise<Buffer> {
  let pass: Awaited<ReturnType<typeof redactSensitiveInputs>> | undefined;
  if (shouldRedactInputs(undefined)) {
    const masking = redactSensitiveInputs(page);
    try {
      pass = await withinReadLimit(masking, "masking its sensitive fields for a screenshot", limitMs);
    } catch (err) {
      void masking.then((late) => late.restore()).catch(() => undefined);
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
      await withinReadLimit(pass.restore(), "putting back its masked fields", limitMs).catch((err: unknown) => {
        log.warn({ err: err instanceof Error ? err.message : String(err) }, "could not put back masked fields");
      });
    }
  }
}
