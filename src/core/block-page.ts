/**
 * Tells a page that stands in the way of the one asked for: a CAPTCHA, a
 * check of the browser, a page that says it was blocked. And why a page is
 * blank. Read as an ordinary page, the first three get described, judged,
 * or tried again and again.
 *
 * Nothing here gets past such a page, and nothing is refused because of one:
 * it is only said. An ordinary page taken for one would make a caller give
 * up on it, so a single sign is never enough. Words count only on a short
 * page, or an article about CAPTCHAs would be one, and a CAPTCHA next to a
 * form to fill in, as on many sign-in pages, belongs to an ordinary page.
 *
 * The evidence names the signs in this module's words, never in the page's.
 */
import type { Frame, Page, Request } from "playwright";

import { browserNameOf, errorPageOf } from "./browser/browser-name.js";
import { netReason } from "./error-text.js";
import { failedLoadOf } from "./failed-load.js";
import { getLogger } from "./logger.js";
import { withinReadLimit } from "./page-read-limit.js";
import type { ConsoleError } from "./types.js";
import { withoutFragment } from "./without-fragment.js";

const log = getLogger("block-page");

/**
 * - `captcha`: something only a person can answer, in place of the page.
 * - `bot_check`: the site is checking the browser, and may let it through.
 * - `blocked`: the site refused this browser or address.
 * - `captcha_in_form`: an ordinary page with a CAPTCHA next to its form.
 * - `blank`: nothing to see on the page.
 * - `not_loaded`: the browser's own page, for one that did not load.
 */
export type PageProblemKind = "captcha" | "bot_check" | "blocked" | "captcha_in_form" | "blank" | "not_loaded";

export interface PageProblem {
  kind: PageProblemKind;
  /** The signs it was told by; for a page that is blank or did not load, why. */
  evidence: string[];
}

/** What a page shows of the signs. Read in the page, so none of it can be relied on for more than a hint. */
export interface PageSigns {
  /** The HTTP status of the document; 0 when the browser does not say. */
  status: number;
  /** The start of the title and visible text, and how long the text is. */
  text: string;
  textLength: number;
  /** A CAPTCHA the visitor can see. */
  captcha: boolean;
  /** A field to type the answer to a picture into. */
  captchaField: boolean;
  /** A script of a service that checks browsers before the page is shown. */
  checkScript: boolean;
  /** Something to fill in besides a CAPTCHA. */
  form: boolean;
  /** An image, video, drawing, frame or control that takes up room, or a background picture. */
  somethingVisible: boolean;
  scripts: number;
}

/** A page with this much text or more is judged by its words no longer. */
const SHORT_PAGE_CHARS = 600;
const PROBE_LIMIT_MS = 2_000;

/** How long a check of the browser may take before the page is read as it is. */
export const BOT_CHECK_LIMIT_MS = 15_000;
const BOT_CHECK_INTERVAL_MS = 500;

/** Frames that hold a CAPTCHA. One made to be invisible asks the visitor nothing until the page has it do so. */
const CAPTCHA_FRAME =
  /^https:\/\/(?:(?:www\.)?(?:google\.com|recaptcha\.net)\/recaptcha\/(?:api2|enterprise)\/(?:anchor|bframe)|(?:[\w-]+\.)*hcaptcha\.com\/|challenges\.cloudflare\.com\/|(?:[\w-]+\.)*(?:arkoselabs|funcaptcha)\.com\/|(?:[\w-]+\.)*captcha-delivery\.com\/captcha\/|(?:[\w-]+\.)*geetest\.com\/)/;
const INVISIBLE_CAPTCHA = /[?&#](?:size|frame)=(?:invisible|checkbox-invisible)\b/;
/** Smaller than this is a badge or a hidden frame. */
const CAPTCHA_MIN = { width: 120, height: 40 };

const CHECKING =
  /\bjust a moment\b|\bchecking (?:your browser|if the site connection is secure)\b|\bverifying (?:that )?you are (?:a )?human\b|\bneeds to review the security of your connection\b|\b(?:verifying|checking) your (?:browser|connection)\b|\benable javascript and cookies to continue\b/;
const HUMAN =
  /\b(?:verify|confirm|prove|make sure) (?:that )?you(?:'re| are) (?:a |not a )?(?:human|person|robot)\b|\bnot a robot\b|\bare you (?:a )?(?:human|robot)\b|\bpress (?:&|and) hold\b|\b(?:complete|solve) the (?:security check|captcha|challenge|puzzle)\b|\benter the characters you see\b|\bhuman verification\b/;
const REFUSED =
  /\byou have been (?:temporarily )?blocked\b|\bunusual (?:traffic|activity)\b|\bautomated (?:access|requests?|queries|traffic)\b|\btoo many requests\b|\b(?:being|been) rate.limited\b|\brequest (?:was |has been )?blocked\b|\brequest unsuccessful\b|\bincident id\b|\baccess denied\b[^]*\breference #|\bblocked (?:by|for) (?:our |a )?(?:security|network security|firewall)\b/;

/** Read the signs. Undefined when the page does not answer, or is on its way elsewhere. */
export async function readSigns(page: Page): Promise<PageSigns | undefined> {
  try {
    const inPage = await withinReadLimit(page.evaluate(probe, SHORT_PAGE_CHARS), "looking for a block page", PROBE_LIMIT_MS);
    // A stand-in for a page answers with something else.
    if (typeof inPage?.textLength !== "number") return undefined;
    return {
      ...inPage,
      status: inPage.status || (await statusInWebKit(page)),
      captcha: inPage.captcha || (await hasCaptchaFrame(page)),
    };
  } catch (err) {
    log.debug({ err: err instanceof Error ? err.message : String(err) }, "could not look for a block page");
    return undefined;
  }
}

/**
 * Runs in the page, and so defines no function by assigning it to a name:
 * under tsx, esbuild wraps one in `__name(...)`, which the page does not have.
 */
function probe(textMax: number): PageSigns {
  const [seen] = [
    (el: Element, width = 1, height = 1): boolean => {
      const box = el.getBoundingClientRect();
      return (
        box.width >= width && box.height >= height && (typeof el.checkVisibility !== "function" || el.checkVisibility({ visibilityProperty: true }))
      );
    },
  ];
  const [some, isCaptchaField, isSearch] = [
    (selector: string, width?: number, height?: number): boolean =>
      Array.from(document.querySelectorAll(selector)).some((el) => seen(el, width, height)),
    (el: Element): boolean => /captcha/i.test(`${el.getAttribute("name")} ${el.id}`),
    // Many sites have a search field on every page, a block page included.
    (el: Element): boolean =>
      el.getAttribute("type") === "search" || el.getAttribute("role") === "searchbox" || /^(?:q|query|search|s)$/i.test(el.getAttribute("name") ?? ""),
  ];
  const nav = performance.getEntriesByType("navigation")[0] as (PerformanceEntry & { responseStatus?: number }) | undefined;
  const body = document.body as HTMLElement | null;
  const text = (body?.innerText ?? "").trim();
  const own = window as unknown as Record<string, unknown>;
  const fields = Array.from(document.querySelectorAll("input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=checkbox]), select, textarea")).filter(
    (el) => seen(el),
  );
  return {
    status: nav?.responseStatus ?? 0,
    text: `${document.title}\n${text.slice(0, textMax)}`.toLowerCase().replace(/[\u2018\u2019]/g, "'"),
    textLength: text.length,
    captcha: some(".g-recaptcha, .h-captcha, .cf-turnstile, #px-captcha", 120, 40),
    captchaField: fields.some(isCaptchaField),
    checkScript:
      "_cf_chl_opt" in own ||
      Array.from(document.scripts).some((s) =>
        /\/cdn-cgi\/challenge-platform\/(?!scripts\/jsd)|captcha-delivery\.com|_Incapsula_Resource|\.awswaf\.com|\/px\/captcha|px-cloud\.net/.test(s.src),
      ),
    form: fields.some((el) => !isCaptchaField(el) && !isSearch(el)),
    somethingVisible:
      some("img, picture, svg, canvas, video, audio, iframe, object, embed, input, button, select, textarea, a[href]") ||
      Array.from(document.querySelectorAll("*")).some((el) => el.shadowRoot !== null && seen(el)) ||
      [document.documentElement, ...(body ? [body, ...Array.from(body.children)] : [])].some((el) => getComputedStyle(el).backgroundImage !== "none"),
    scripts: document.scripts.length,
  };
}

/** The HTTP status of the page a tab of WebKit shows, which a page cannot read there. 0 when it is not known. */
async function statusInWebKit(page: Page): Promise<number> {
  if (browserNameOf(page) !== "webkit") return 0;
  const requests = await withinReadLimit(page.requests(), "looking for a block page", PROBE_LIMIT_MS);
  const shown = withoutFragment(page.url());
  const own = (request: Request): boolean => {
    try {
      return request.isNavigationRequest() && request.frame() === page.mainFrame() && withoutFragment(request.url()) === shown;
    } catch {
      return false; // A service worker's request has no frame.
    }
  };
  // One that failed, such as a download, has left the page as it was.
  const last = requests.filter((r) => own(r) && r.failure() === null && r.existingResponse() !== null).at(-1);
  return last?.existingResponse()?.status() ?? 0;
}

/** The frames are asked for by the browser: a closed shadow root hides them from the page's own scripts. */
async function hasCaptchaFrame(page: Page): Promise<boolean> {
  const frames = page.frames().filter((f) => CAPTCHA_FRAME.test(f.url()) && !INVISIBLE_CAPTCHA.test(f.url()));
  for (const frame of frames.slice(0, 5)) {
    if (await isShown(frame)) return true;
  }
  return false;
}

async function isShown(frame: Frame): Promise<boolean> {
  try {
    const element = await withinReadLimit(frame.frameElement(), "looking for a block page", PROBE_LIMIT_MS);
    const box = await withinReadLimit(element.boundingBox(), "looking for a block page", PROBE_LIMIT_MS);
    return box !== null && box.width >= CAPTCHA_MIN.width && box.height >= CAPTCHA_MIN.height;
  } catch {
    return false;
  }
}

/** The page in the way that the signs add up to: two of them at least. */
export function blockPageOf(signs: PageSigns): PageProblem | undefined {
  const { status, text, captcha, captchaField, checkScript, form } = signs;
  const short = signs.textLength < SHORT_PAGE_CHARS;
  const says = (words: RegExp, what: string): string[] => (short && words.test(text) ? [`its text ${what}`] : []);
  const script = checkScript ? ["a script that checks the browser"] : [];
  const answered = (...codes: number[]): string[] => (codes.includes(status) ? [`HTTP status ${status}`] : []);
  const widget = captcha ? ["a CAPTCHA on it"] : [];

  if (form && (captcha || captchaField)) return { kind: "captcha_in_form", evidence: [...widget, "a form to fill in"] };

  const human = [...widget, ...(captchaField ? ["a field for the answer to a CAPTCHA"] : []), ...says(HUMAN, "asks to confirm that the visitor is human")];
  if (human.length > 0 && short) {
    const evidence = [...human, ...script, ...answered(403, 429, 503), ...(captcha ? ["hardly any other content"] : [])];
    if (evidence.length > 1) return { kind: "captcha", evidence };
  }
  const checking = [...says(CHECKING, "says that the browser is being checked"), ...script, ...answered(403, 503)];
  if (short && checking.length > 1) return { kind: "bot_check", evidence: checking };
  const refused = [...says(REFUSED, "says that access was refused"), ...answered(403, 429)];
  if (refused.length > 1) return { kind: "blocked", evidence: refused };
  return undefined;
}

/** What else a call knows about the page. */
export interface PageFindings {
  /** An empty place for content counts as loading too, so on a blank page an unanswered request says more. */
  stillLoading: boolean;
  consoleErrors: readonly ConsoleError[];
  network?: {
    requests: ReadonlyArray<{ resource_type?: string; status: number | null; duration_ms: number | null; mocked?: true }>;
    failures: ReadonlyArray<{ resource_type?: string }>;
  };
}

/** Why a page with nothing to see is blank. */
export function blankPageOf(signs: PageSigns, { stillLoading, consoleErrors, network }: PageFindings): PageProblem | undefined {
  if (signs.textLength > 0 || signs.somethingVisible) return undefined;
  const isScript = (r: { resource_type?: string }): boolean => r.resource_type === "script";
  const failed =
    (network?.failures.filter(isScript).length ?? 0) + (network?.requests.filter((r) => isScript(r) && (r.status ?? 0) >= 400).length ?? 0);
  const threw = consoleErrors.some((e) => e.type === "pageerror");
  const waiting = stillLoading && (network?.requests.some((r) => r.status === null && r.duration_ms === null) ?? true);
  const why = [
    ...(failed > 0 ? [`${failed === 1 ? "a script" : `${failed} scripts`} of the page failed to load`] : []),
    ...(threw ? ["a script of the page ended with an error"] : []),
    ...(waiting ? ["it was still loading"] : []),
  ];
  const sender = network?.requests.filter((r) => r.resource_type === "document").at(-1)?.mocked ? "a rule of `mocks`" : "the site";
  const empty = signs.scripts === 0 ? `${sender} sent a page without content` : "its scripts ran without an error and put nothing on it";
  return { kind: "blank", evidence: why.length > 0 ? why : [empty] };
}

/** What is wrong with the page a call has read, if anything. Never throws. */
export async function findPageProblem(page: Page, findings: PageFindings): Promise<PageProblem | undefined> {
  if (await errorPageOf(page)) {
    const last = failedLoadOf(page);
    return { kind: "not_loaded", evidence: [last?.simulated ?? netReason(last?.error ?? "no reason given")] };
  }
  const signs = await readSigns(page);
  return signs && (blockPageOf(signs) ?? blankPageOf(signs, findings));
}

/**
 * Wait while the site checks the browser, which many do for a few seconds
 * before they show the page. Returns whether it was doing so, and has
 * stopped: then there is another page to settle.
 */
export async function waitOutBotCheck(page: Page, pause: (ms: number) => Promise<unknown>): Promise<boolean> {
  const checking = async (): Promise<boolean | undefined> => {
    const signs = await readSigns(page);
    return signs && blockPageOf(signs)?.kind === "bot_check";
  };
  if (!(await checking())) return false;
  for (const until = Date.now() + BOT_CHECK_LIMIT_MS; Date.now() < until; ) {
    await pause(BOT_CHECK_INTERVAL_MS);
    // A page that does not answer is on its way to the next one.
    if ((await checking()) === false) return true;
  }
  return false;
}

const ASK = "Tell your user, who can open the page in their own browser, or get past it in the window of a session that you give them with handoff";

const MEANING: Record<PageProblemKind, (evidence: string) => string> = {
  captcha: (e) =>
    `This is a CAPTCHA, not the page that was asked for (${e}). PixelCheck does not solve one, and a retry shows it again. ${ASK}.`,
  bot_check: (e) =>
    `The site was still checking the browser after ${BOT_CHECK_LIMIT_MS / 1000} s, so this is not the page that was asked for (${e}). Try again once, a few minutes later. ${ASK}.`,
  blocked: (e) =>
    `The site refused this browser, so this is not the page that was asked for (${e}). Do not retry: that can make the block last longer. ${ASK}.`,
  captcha_in_form: () => "The page has a CAPTCHA next to its form. PixelCheck does not solve one, so sending the form may need a person (handoff).",
  blank: (e) => `The page is blank: no text, picture or control on it. Why: ${e}.`,
  not_loaded: (e) => `The page at url_final did not load: ${e} The reply describes the browser's own page in its place.`,
};

/** What the problem means for whoever asked for the page, an AI above all, and what to do. */
export function explainProblem({ kind, evidence }: PageProblem): string {
  return MEANING[kind](evidence.join("; "));
}
