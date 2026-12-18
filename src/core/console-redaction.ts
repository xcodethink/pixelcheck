import { redactText } from "./url-redaction.js";

/**
 * A console error, uncaught page error or failed request with credentials
 * removed from its text and location: a script URL or a stack trace can
 * carry a token in its query, and a failed request names its full URL.
 * Both capture sites (the browser primitives and the audit recorder) pass
 * every entry through this before it is stored, so nothing downstream sees
 * the raw text.
 */
export function redactConsoleError<T extends { text: string; location?: string }>(entry: T): T {
  return {
    ...entry,
    text: redactText(entry.text),
    ...(entry.location === undefined ? {} : { location: redactText(entry.location) }),
  };
}
