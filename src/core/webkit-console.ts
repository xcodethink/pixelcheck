/**
 * What differs in WebKit between a page's problems and what is said of them.
 *
 * It reports a failed request as Chromium does, but for one that the CORS
 * policy stopped. Of that it says first why, without an address; then, for
 * most kinds of request, that this kind could not load the address; and
 * only then that the request failed, with the reason once more.
 *
 * For what Chromium does, see console-errors.ts.
 */

/** Why the CORS policy stopped a request: the first message, and the text the request fails with. */
const REASON = /\bAccess-Control-|^Preflight response /;
/** The second message. */
const CANNOT_LOAD = /\bcannot load .* due to access control checks\.$|^Cross-origin script load denied by /i;

const REASONS_KEPT = 50;

/** Tells which messages and which failed request are about the same problem. Bounded, like all that a page can make grow. */
export class StoppedRequests {
  private readonly reasons: Array<{ text: string; correct: ((text: string) => void) | undefined }> = [];
  /** Reasons that may still be followed by the second message. */
  private open = 0;

  isReason(text: string): boolean {
    return REASON.test(text);
  }

  /** `text`, a reason, was reported; `correct` puts another text in its place. */
  add(text: string, correct: ((text: string) => void) | undefined): void {
    this.open++;
    this.reasons.push({ text, correct });
    if (this.reasons.length > REASONS_KEPT) this.reasons.shift();
  }

  /** Whether `text` is the second message about a request whose reason was reported. */
  covers(text: string): boolean {
    if (this.open === 0 || !CANNOT_LOAD.test(text)) return false;
    this.open--;
    return true;
  }

  /** Whether the failure of the request to `url` was reported by its reason, which then gets the address. */
  failed(url: string, errorText: string): boolean {
    const i = this.reasons.findIndex(({ text }) => text === errorText);
    if (i < 0) return false;
    this.reasons.splice(i, 1)[0]!.correct?.(`${errorText} ${url}`);
    return true;
  }
}
