import * as fs from "node:fs";
import dotenv from "dotenv";
import { getLogger } from "./logger.js";

/**
 * The global env file (`~/.pixelcheck/.env`, under PIXELCHECK_HOME) is
 * where a global install keeps PixelCheck's own settings, ANTHROPIC_API_KEY
 * first, so no project needs a `.env` for them. Only those settings load
 * from it. Anything else in the file stays out of the process, where a
 * scenario's `${env.X}` could read it: that includes the variables only
 * scenarios and personas read through their templates, such as a persona's
 * test account password. A project's `.env` is not affected.
 */

/**
 * Settings PixelCheck reads that have none of its prefixes. A test holds
 * this list to every variable the source reads by name.
 */
const OWN_NAMES: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "LOG_LEVEL",
  "LOG_PRETTY",
  "LOG_FILE",
  // Notifications
  "SLACK_WEBHOOK",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_CHAT_ID",
  // Local model
  "OLLAMA_BASE_URL",
  "OLLAMA_CHAT_MODEL",
  "OLLAMA_MODEL",
  // Temporary inbox and admin pages
  "MAIL_TM_BASE",
  "ADMIN_COOKIE",
  // Stripe test values for `${stripe.x}`
  "STRIPE_TEST_CARD_NUMBER",
  "STRIPE_TEST_CARD_EXP",
  "STRIPE_TEST_CARD_CVC",
  "STRIPE_TEST_PUBLISHABLE_KEY",
]);

/**
 * Whether `name` is one of PixelCheck's own settings: a name that starts
 * with PIXELCHECK_ or AUDIT_, or one of the settings in OWN_NAMES.
 */
export function isPixelcheckSetting(name: string): boolean {
  return OWN_NAMES.has(name) || /^(?:PIXELCHECK|AUDIT)_[A-Z0-9_]+$/.test(name);
}

/**
 * Load PixelCheck's own settings from the global env file at `file` into
 * `env`. A variable `env` already has, from the shell or the project's
 * `.env`, keeps its value. A missing or unreadable file loads nothing.
 * Returns the names loaded and the names ignored; values are never logged.
 */
export function loadGlobalEnvFile(
  file: string,
  env: NodeJS.ProcessEnv = process.env,
): { loaded: string[]; ignored: string[] } {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { loaded: [], ignored: [] };
  }
  const loaded: string[] = [];
  const ignored: string[] = [];
  for (const [name, value] of Object.entries(dotenv.parse(text))) {
    if (!isPixelcheckSetting(name)) {
      ignored.push(name);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(env, name)) continue;
    env[name] = value;
    loaded.push(name);
  }
  if (ignored.length > 0) {
    getLogger("global-env").debug(
      { file, count: ignored.length, names: ignored },
      `ignored ${ignored.length} variable(s) in the global env file that are not PixelCheck settings`,
    );
  }
  return { loaded, ignored };
}
