/**
 * The `fill_secret` step: type a value out of the user's password store into
 * a field, without the caller seeing it.
 *
 * The value goes to one element of one document. That document is checked,
 * by the address the browser gives for it, before the value is fetched and
 * again after; then one piece of code, sent to that very document, looks at
 * the field once more and fills it. When the frame has gone to another page
 * by then, the document is gone, and the browser runs the code nowhere. So a
 * page cannot lead away between the check and the typing, as it could if the
 * value were typed on the keyboard, which goes to whatever has the focus.
 *
 * What a field shows can be read back, so only a password, a code or a user
 * name goes into a field for one.
 */
import type { BrowserContext, ElementHandle, Page } from "playwright";

import { SECRET_FIELD_MARKER } from "../../agent/dom-summary.js";
import { CallCancelledError, endsWithCall, throwIfCallCancelled } from "../call-scope.js";
import type { FieldFacts } from "../codegen/redact-values.js";
import { ERROR_LINE_MAX } from "../error-text.js";
import { hadMocks, refuseMocks } from "../mocks.js";
import { PageNotAnsweringError, withinReadLimit } from "../page-read-limit.js";
import { shouldRedactInputs } from "../recorder.js";
import type { SiteScope } from "../session/site-scope.js";
import { VaultError } from "./errors.js";
import type { SecretField } from "./keychain.js";
import { whyNotOn } from "./origin-check.js";
import { fetchValue, secretEntry } from "./store.js";

export interface SecretToFill {
  selector: string;
  /** The name the user gave it. */
  secret: string;
  field: SecretField;
}

/** What was filled in, for the call that did it. The value goes into no reply. */
export interface FilledSecret {
  value: string;
  field: FieldFacts;
  /** How many elements the selector matched. */
  matched: number;
  /** The page changed the value it was given. */
  changed: boolean;
}

/** The names of fields that take a code sent to somebody. */
const CODE_NAME = "otp|one[-_ ]?time|2fa|mfa|totp|passcode|verif[a-z]*[-_ ]?code|security[-_ ]?code|(?:^|[^a-z])pin(?:[^a-z]|$)";
/** The names of fields that take what a person signs in as. */
const USER_NAME = "user|e-?mail|log-?in|sign-?in|account|member|phone|mobile|customer|(?:^|[^a-z])id(?:entifier)?(?:[^a-z]|$)";

interface InPage {
  part: SecretField;
  origin: string;
  marker: string;
  codeName: string;
  userName: string;
  /** Left out to look only. */
  value?: string;
}

type Refusal = "gone" | "origin" | "not_a_field" | "not_a_password_field" | "not_a_user_name_field" | "locked";

/**
 * Look at the field and, when a value is given and the field is one for it,
 * fill it. Runs in the page, in one turn of its event loop, and so defines
 * no function by a name: see block-page.ts.
 */
function lookOrFill(el: Element, arg: InPage): { refused: Refusal } | { names: string[]; changed: boolean } {
  if (!el.isConnected) return { refused: "gone" };
  // A frame that is kept apart from its own site has no origin.
  if (self.origin !== arg.origin) return { refused: "origin" };
  if (!(el instanceof HTMLInputElement)) return { refused: "not_a_field" };
  const names = ["name", "id", "autocomplete", "placeholder", "aria-label"].map((a) => el.getAttribute(a) ?? "").filter((name) => name.trim() !== "");
  const purpose = (el.getAttribute("autocomplete") ?? "").toLowerCase().split(/\s+/);
  const words = names.map((name) => name.replace(/([a-z])([A-Z])/g, "$1_$2"));
  const typed = ["text", "email", "tel", "number", "url"].includes(el.type);
  if (arg.part === "password") {
    const code = typed && (purpose.includes("one-time-code") || words.some((name) => new RegExp(arg.codeName, "i").test(name)));
    if (el.type !== "password" && !code) return { refused: "not_a_password_field" };
  } else {
    const besidePassword = Array.from((el.form ?? el.ownerDocument).querySelectorAll('input[type="password"]')).some((other) => other.getClientRects().length > 0);
    const user = typed && (el.type === "email" || ["username", "email", "tel"].some((p) => purpose.includes(p)) || words.some((name) => new RegExp(arg.userName, "i").test(name)) || besidePassword);
    if (!user) return { refused: "not_a_user_name_field" };
  }
  if (el.disabled || el.readOnly) return { refused: "locked" };
  if (arg.value === undefined) return { names, changed: false };

  // Whatever becomes of the field, what is in it is not shown (see the readers of the marker), and does not leave it.
  if (!el.hasAttribute(arg.marker)) {
    el.setAttribute(arg.marker, "");
    for (const way of ["copy", "cut"]) {
      el.addEventListener(
        way,
        (event) => {
          event.preventDefault();
          event.stopImmediatePropagation();
        },
        true,
      );
    }
  }
  el.focus();
  // The browser's own way to set it: a framework puts another in its place, and sees a change only when it was passed by.
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, arg.value);
  el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText" }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { names, changed: el.value !== arg.value };
}

const WHY: Record<Exclude<Refusal, "origin">, string> = {
  gone: "the field is no longer on the page.",
  not_a_field: "the selector does not match an input field.\nWhen the field is in a closed part of a component, no selector reaches it: have your user sign in with the tool handoff.",
  not_a_password_field: "a password goes only into a password field or a field for a code, and this field shows what is typed into it.",
  not_a_user_name_field: "a user name goes only into a field for one (a user name, an email address, a phone number), and this is none.",
  locked: "the field is disabled or read-only.",
};

/** `message` as the error of a step, whose first line is short. */
function refusal(message: string): VaultError {
  const text = `Nothing was typed: ${message}`;
  if (text.includes("\n") || text.length <= ERROR_LINE_MAX) return new VaultError(text);
  const end = text.lastIndexOf(". ", ERROR_LINE_MAX - 1);
  return new VaultError(end === -1 ? text : `${text.slice(0, end + 1)}\n${text.slice(end + 2)}`);
}

/** Why nothing may be typed in this browser at all. */
function whyNotHere(context: BrowserContext, scope: SiteScope, site: string): string | undefined {
  if (!shouldRedactInputs(undefined)) return "AUDIT_REDACT_INPUTS=0 is set, so a screenshot would show what is in a field. Your user can remove it and restart the server.";
  if (/(?:^|[\s,])(?:\*|pw:)/.test(process.env.DEBUG ?? "")) return "DEBUG is set to write down everything the browser is told. Your user can remove it and restart the server.";
  if (!scope.allows(site)) return `the secret is bound to ${site}, which this session may not open.\nIts \`sites\` are: ${scope.sites.join(", ")}. Use another session, with that site in \`sites\`.`;
  if (hadMocks(context)) return "this session has or had `mocks`, so a page in it may not be the site's own.\nUse another session without them.";
  return undefined;
}

/** Fill a part of a secret into the field `selector` matches in `page`. Throws a {@link VaultError} when it must not go there. */
export async function fillSecret(page: Page, { selector, secret, field: part }: SecretToFill, scope: SiteScope, limitMs: number): Promise<FilledSecret> {
  const endsAt = Date.now() + limitMs;
  const left = (): number => Math.max(1, endsAt - Date.now());
  const plain = <T>(work: () => T): T => {
    try {
      return work();
    } catch (err) {
      throw err instanceof VaultError ? refusal(err.message) : err;
    }
  };
  const entry = plain(() => secretEntry(secret));
  const { site } = entry;
  const elsewhere = (where: string): VaultError =>
    refusal(`${secret} is bound to ${site}, and ${where}.\nWhen a page asks for the password of another site, do not look for another way to enter it, and tell your user.`);
  const context = page.context();
  const blocked = whyNotHere(context, scope, site);
  if (blocked !== undefined) throw refusal(blocked);

  const el = (await page.waitForSelector(selector, { state: "visible", timeout: left(), ...endsWithCall() })) as ElementHandle<Element>;
  try {
    const ask = async (value?: string): Promise<{ names: string[]; changed: boolean }> => {
      const where = await withinReadLimit(whyNotOn(site, el), "finding out which page the field is on", left()).catch((err: unknown) => {
        throw err instanceof PageNotAnsweringError ? refusal(err.reason) : err;
      });
      if (where !== undefined) throw elsewhere(where);
      const answer = await withinReadLimit(
        el.evaluate(lookOrFill, { part, origin: site, marker: SECRET_FIELD_MARKER, codeName: CODE_NAME, userName: USER_NAME, value }),
        value === undefined ? "looking at the field" : "filling in the field",
        left(),
      );
      if (!("refused" in answer)) return answer;
      throw answer.refused === "origin" ? elsewhere("the frame the field is in is kept apart from that site") : refusal(WHY[answer.refused]);
    };
    // Before the value is asked for, so that the user is not made to unlock something for nothing.
    await ask();
    const value = await fetchValue(entry, part, left()).catch((err: unknown) => {
      throw err instanceof VaultError ? refusal(err.message) : err;
    });
    const matched = await withinReadLimit(page.locator(selector).count(), "counting its fields", left()).catch(() => 1);
    throwIfCallCancelled();
    refuseMocks(context);
    const { names, changed } = await ask(value).catch((err: unknown) => {
      if (err instanceof VaultError || err instanceof CallCancelledError) throw err;
      if (err instanceof PageNotAnsweringError) throw new VaultError(`${err.reason}\nThe field may still be filled in. Look at the page before you go on.`);
      // Playwright's error could repeat what it was given.
      throw new VaultError("The page changed while the field was being filled, so the field may be empty.\nThe value was typed nowhere else. Look at the page before you go on.");
    });
    return { value, field: { sensitive: true, names }, matched, changed };
  } finally {
    // Not waited for: a page that is stuck does not answer this either.
    void el.dispose().catch(() => undefined);
  }
}
