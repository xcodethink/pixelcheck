/**
 * Environment variables only PixelCheck itself reads.
 *
 * A scenario or persona file can put a variable's value into an address it
 * chooses, a field on a page or a mail check. That is what `${env.X}` is
 * for, with the file's own test values. PixelCheck's own secrets are never
 * needed there, and a file copied from someone else must not be able to
 * send them away, so every place that fills in a variable refuses these.
 */

/** The model key, the admin pages' cookie, and where run notices are sent. */
export const PRIVATE_ENV_KEYS: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ADMIN_COOKIE",
  "SLACK_WEBHOOK",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_CHAT_ID",
]);

/** A file asked for one of {@link PRIVATE_ENV_KEYS}. Never retried: the name does not change. */
export class PrivateEnvError extends Error {
  constructor(name: string) {
    super(
      `${name} is a PixelCheck setting that scenarios and personas cannot read, so that a copied file ` +
        "cannot send it anywhere.\nIf the page under test needs this value, set it under another name and use that name.",
    );
    this.name = "PrivateEnvError";
  }
}

/** Throw when `name` is private. Any letter case counts: Windows reads them alike. */
export function refusePrivateEnv(name: string): void {
  const upper = name.toUpperCase();
  if (PRIVATE_ENV_KEYS.has(upper)) throw new PrivateEnvError(upper);
}

/** The value of the variable a file names, or a refusal. */
export function readEnvForFile(name: string): string | undefined {
  refusePrivateEnv(name);
  return process.env[name];
}
