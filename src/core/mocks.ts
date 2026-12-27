/**
 * A simulated network: rules that answer a page's requests in place of the
 * server, and a switch that takes the browser offline.
 *
 * Both belong to a browser context, and are kept beside it here: every tab
 * of the context has them, and a browser that stays open keeps them until
 * they are replaced. A request that no rule matches goes its usual way,
 * through the network guard. A rule is no way past the check of the address
 * a call opens: that one is made before there is a browser.
 *
 * What a rule cannot answer:
 * - The request a redirect leads to. The browser follows a redirect without
 *   asking again, so it goes to the server, through the guard.
 * - What a service worker answers from its own store, or asks the server for
 *   itself. So service workers are kept out while there are rules: no page
 *   can start one, and pages go past those that are there already.
 * - A WebSocket, and the requests of a shared worker.
 *
 * The browser's own offline switch does not stop the rules, which answer
 * before the network is asked, and it does nothing on a page that loads at
 * a persona's speed: of two network conditions set for one page the first
 * one holds. {@link setOffline} takes care of both.
 *
 * Rules and a speed go through the connection that is kept to each page (see
 * page-connection.ts), so what they needed is switched off when they end.
 * {@link switchOff} does what cannot be done offline.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { BrowserContext, Page, Request, Route } from "playwright";
import { z } from "zod";

import { browserNameOf } from "./browser/browser-name.js";
import { clipText } from "./error-text.js";
import { getLogger } from "./logger.js";
import { NETWORK_PROFILES, type NetworkProfile } from "./network-profiles.js";
import { connectionTo } from "./page-connection.js";
import { checkUploads, UploadRefusedError } from "./upload-guard.js";
import { urlGlob, UrlGlobError } from "./url-glob.js";

const log = getLogger("mocks");

export const MAX_MOCK_RULES = 20;
/** Content of one rule, in bytes. */
export const MAX_MOCK_BYTES = 1024 * 1024;
export const MAX_MOCK_DELAY_MS = 30_000;
/** Characters of a rule's address pattern the reply repeats. */
const URL_SHOWN = 120;

/** One rule: which requests it answers, and what with. */
export interface MockRule {
  /** The address, with wildcards as `page.route` has them: `**\/api/orders`. */
  url: string;
  /** Any method when left out. */
  method?: string;
  /** Default 200. */
  status?: number;
  headers?: Record<string, string>;
  /** The content, in one of three ways. */
  json?: unknown;
  body?: string;
  /** A file of the project folder. */
  body_file?: string;
  /** Wait this long before answering. */
  delay_ms?: number;
  /** Fail the connection instead of answering. */
  fail?: boolean;
}

export class MockRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MockRuleError";
  }
}

interface Rule {
  /** The rule as the caller gave it. */
  given: MockRule;
  matches(url: string): boolean;
  method: string | undefined;
  delayMs: number;
  /** Undefined: the connection fails. */
  response: { status: number; headers: Record<string, string>; body?: string | Buffer } | undefined;
  /** The address and the answer, for the reply: `**\/api/orders → 500`. */
  text: string;
}

/** Rules that {@link checkMocks} has accepted. */
export class CheckedMocks {
  constructor(readonly rules: readonly Rule[]) {}
}

// ── Checking ───────────────────────────────────────────────────────────

const CONTENT = ["json", "body", "body_file"] as const;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const Headers = z.record(z.string(), z.string("must have text values")).superRefine((headers, ctx) => {
  for (const [name, value] of Object.entries(headers)) {
    const why = !HEADER_NAME.test(name)
      ? "is not the name of a header"
      : /[\r\n\0]/.test(value)
        ? "has a line break in its value"
        : // With these the network guard says what it refused.
          /^x-pixelcheck-/i.test(name)
          ? "is one of PixelCheck's own"
          : undefined;
    if (why) ctx.addIssue({ code: "custom", message: `cannot be used: ${JSON.stringify(clipText(name, 40))} ${why}` });
  }
});

/** A whole number from `min` to `max`. */
function wholeNumber(min: number, max: number, what: string) {
  const message = `must be ${what} from ${min.toLocaleString("en-US")} to ${max.toLocaleString("en-US")}`;
  return z.number(message).refine((n) => Number.isInteger(n) && n >= min && n <= max, message);
}

const RuleShape = z.strictObject({
  url: z.string('must be the address to answer, such as "**/api/orders"'),
  method: z.string().regex(/^[A-Za-z]{1,20}$/, "must be an HTTP method, such as POST").optional(),
  status: wholeNumber(200, 599, "an HTTP status").optional(),
  headers: Headers.optional(),
  json: z.unknown().optional(),
  body: z.string().optional(),
  body_file: z.string().optional(),
  delay_ms: wholeNumber(0, MAX_MOCK_DELAY_MS, "a number of milliseconds").optional(),
  fail: z.boolean().optional(),
});

/**
 * Check a call's rules. Throws a {@link MockRuleError} that names every
 * problem. A `body_file` is read here, so what a rule answers does not
 * change while it is in use.
 */
export function checkMocks(given: unknown): CheckedMocks {
  if (given instanceof CheckedMocks) return given;
  if (!Array.isArray(given)) throw new MockRuleError('`mocks` must be a list of rules, such as [{"url": "**/api/orders", "status": 500}].');
  if (given.length > MAX_MOCK_RULES) throw new MockRuleError(`\`mocks\` has ${given.length} rules; a call takes at most ${MAX_MOCK_RULES}.`);
  const problems: string[] = [];
  const rules = given.map((rule: unknown, i) => checkRule(rule, (field, why) => void problems.push(`\`mocks[${i}]${field}\` ${why}.`)));
  if (problems.length > 0) throw new MockRuleError(problems.join("\n"));
  return new CheckedMocks(rules.filter((r) => r !== undefined));
}

function checkRule(given: unknown, problem: (field: string, why: string) => void): Rule | undefined {
  const { success, data: rule, error } = RuleShape.safeParse(given);
  if (!success) {
    for (const { path: at, message } of error.issues) {
      const ours = !/^(Invalid|Unrecognized)/.test(message);
      problem(at.length > 0 ? `.${String(at[0])}` : "", ours ? message : `is wrong: ${message[0]!.toLowerCase()}${message.slice(1)}`);
    }
    return undefined;
  }
  let sound = true;
  const wrong = (field: string, why: string): void => {
    sound = false;
    problem(field, why);
  };

  let matches: Rule["matches"] = () => false;
  try {
    matches = urlGlob(rule.url);
  } catch (err) {
    if (!(err instanceof UrlGlobError)) throw err;
    wrong(".url", err.message);
  }

  const has = [...(["status", "headers"] as const), ...CONTENT].filter((field) => rule[field] !== undefined);
  const content = CONTENT.filter((field) => rule[field] !== undefined);
  if (rule.fail && has.length > 0) wrong("", `has fail and ${has.join(" and ")}; a connection that fails has no answer`);
  else if (content.length > 1) wrong("", `has ${content.join(" and ")}; give only one`);
  else if (!rule.fail && rule.status === undefined && content.length === 0) {
    wrong("", "does not say what to answer; give status, json, body, body_file or fail");
  }

  const response = rule.fail || !sound ? undefined : responseOf(rule, wrong);
  if (!sound) return undefined;
  const method = rule.method?.toUpperCase();
  const delayMs = rule.delay_ms ?? 0;
  const answer = response ? `${response.status}${delayMs > 0 ? ` after ${delayMs} ms` : ""}` : "connection failed";
  return {
    given: rule,
    matches,
    method,
    delayMs,
    response,
    text: `${method ? `${method} ` : ""}${clipText(rule.url, URL_SHOWN)} → ${answer}`,
  };
}

const TOO_LARGE = "is over 1 MB, the most a rule can answer with";

function responseOf(rule: MockRule, wrong: (field: string, why: string) => void): Rule["response"] {
  const headers = Object.fromEntries(Object.entries(rule.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
  const answer = (body: string | Buffer, type: string): NonNullable<Rule["response"]> => {
    if (Buffer.byteLength(body) > MAX_MOCK_BYTES) wrong(rule.json !== undefined ? ".json" : ".body", TOO_LARGE);
    return { status: rule.status ?? 200, headers: { "content-type": type, ...headers }, body };
  };
  if (rule.json !== undefined) return answer(JSON.stringify(rule.json), "application/json");
  if (rule.body !== undefined) return answer(rule.body, contentTypeOf(rule)!);
  if (rule.body_file === undefined) return { status: rule.status ?? 200, headers };
  try {
    const [file] = checkUploads([rule.body_file]);
    if (file!.bytes <= MAX_MOCK_BYTES) return answer(fs.readFileSync(file!.path), typeOf(file!.name));
    wrong(".body_file", TOO_LARGE);
    return undefined;
  } catch (err) {
    if (!(err instanceof UploadRefusedError)) throw err;
    wrong(".body_file", `cannot be used: ${err.why ?? err.message.replace(/\.$/, "")}`);
    return undefined;
  }
}

/** The type of a rule's `body` or `body_file` when its headers name none; undefined for other content. */
export function contentTypeOf({ body, body_file }: Pick<MockRule, "body" | "body_file">): string | undefined {
  // Named, since a browser takes text without a character set for an old Western one.
  if (body !== undefined) return `text/${/^\s*</.test(body) ? "html" : "plain"}; charset=utf-8`;
  return body_file === undefined ? undefined : typeOf(body_file);
}

const TYPES: Record<string, string> = {
  ".json": "application/json",
  ".html": "text/html; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".xml": "application/xml",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
};

function typeOf(file: string): string {
  return TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

// ── The browser ────────────────────────────────────────────────────────

/** What is simulated in one browser context. */
interface Simulation {
  rules: readonly Rule[];
  /** Answers since the last reply. */
  given: Array<{ rule: Rule; method: string; count: number }>;
  offline: boolean;
  /** Set while the rules are on: takes them off again. */
  remove?: () => Promise<void>;
  /** The pages held at a persona's speed. */
  speeds: Map<Page, NetworkProfile>;
  /** The pages whose requests the browser reports to us, which passing service workers by needs. */
  reported: Set<Page>;
  /** There are or were rules. */
  hadRules?: true;
  /** There can be none from now on. */
  refused?: true;
  /** The browser has a saved sign-in, see {@link keepSiteCode}. */
  signedIn?: true;
  /** Rules that would have answered with such code, since the last reply. */
  withheld: Set<Rule>;
}

/** What a page runs or is made of. `other` has the scripts of workers. */
const SITE_CODE = new Set(["document", "script", "stylesheet", "other"]);

const simulations = new WeakMap<BrowserContext, Simulation>();
const answered = new WeakSet<Request>();

function simulationOf(context: BrowserContext): Simulation {
  let sim = simulations.get(context);
  if (!sim) simulations.set(context, (sim = { rules: [], given: [], offline: false, speeds: new Map(), reported: new Set(), withheld: new Set() }));
  return sim;
}

/** Whether `context` is offline because it was asked to be. */
export function isOffline(context: BrowserContext): boolean {
  return simulations.get(context)?.offline === true;
}

/** Whether PixelCheck answered `request` by a rule, so that it never reached a server. */
export function isMocked(request: Request): boolean {
  return answered.has(request);
}

const NOT_THE_SITE = "so the site is not the cause.";

/** Why `request` failed, when that was simulated. */
export function simulatedFailure(context: BrowserContext, request: Request): string | undefined {
  if (isOffline(context)) return `the browser is offline as asked, ${NOT_THE_SITE} \`offline: false\` ends that.`;
  return answered.has(request) ? `a rule of \`mocks\` with \`fail: true\` fails it, ${NOT_THE_SITE}` : undefined;
}

/** What is simulated and makes `url` load later in `page`, and what to do about it. */
export function delayOf(page: Page, url?: string): string | undefined {
  const sim = simulations.get(page.context());
  const rule = url === undefined ? undefined : sim?.rules.find((r) => r.matches(url));
  if (rule && rule.delayMs > 0) return `A rule of \`mocks\` holds it back for ${rule.delayMs} ms. Pass a larger timeout_ms.`;
  const speed = sim?.speeds.get(page);
  return speed && speed !== FULL_SPEED ? `The persona's speed is ${speed.label.split(" (")[0]}. Raise timeout_ms or pass network_profile: "none".` : undefined;
}

/** The rules in use in `context`, as they were given. */
export function rulesOf(context: BrowserContext): MockRule[] {
  return simulations.get(context)?.rules.map((rule) => rule.given) ?? [];
}

/** Whether rules answer requests in `context`, or did before. */
export function hadMocks(context: BrowserContext): boolean {
  return simulations.get(context)?.hadRules === true;
}

/**
 * From now on `context` takes no rules. A password was typed in it: a rule
 * could answer with a script that reads the field and shows it.
 */
export function refuseMocks(context: BrowserContext): void {
  simulationOf(context).refused = true;
}

/**
 * From now on no rule gives a page, script or style sheet of its own making
 * in `context`. It has a saved sign-in: a script that a rule puts into the
 * signed-in site could read that and send it anywhere, which no tool can.
 */
export function keepSiteCode(context: BrowserContext): void {
  simulationOf(context).signedIn = true;
}

/** Use these rules in `context`, in every tab, in place of those it had. */
export async function setMocks(context: BrowserContext, { rules }: CheckedMocks): Promise<void> {
  const moved = browserNameOf({ context: () => context }) === "webkit" ? rules.findIndex((r) => Math.floor((r.response?.status ?? 0) / 100) === 3) : -1;
  if (moved >= 0) {
    // Playwright cannot give it one, and the page would wait for the answer for ever.
    throw new MockRuleError(
      `\`mocks[${moved}].status\` cannot be ${rules[moved]!.response!.status} in WebKit, which takes no made-up redirect. Leave out \`browser\` to try it in Chromium.`,
    );
  }
  const sim = simulationOf(context);
  if (rules.length > 0) {
    if (sim.refused) {
      throw new MockRuleError(
        "This session takes no `mocks` any more: a password was filled in from your user's password store.\n" +
          "Close it, and open another one with the same `profile`, which is still signed in, and with `mocks`.",
      );
    }
    sim.hadRules = true;
  }
  sim.rules = rules;
  sim.given = [];
  sim.withheld.clear();
  if (rules.length === 0) {
    const { remove } = sim;
    sim.remove = undefined;
    await remove?.();
    await switchOff(sim);
  } else if (!sim.remove) sim.remove = await answerRequests(context, sim);
}

async function answerRequests(context: BrowserContext, sim: Simulation): Promise<() => Promise<void>> {
  const match = (url: URL): boolean => sim.rules.some((r) => r.matches(url.href));
  const handler = (route: Route): Promise<void> => answer(route, sim);
  await context.route(match, handler);
  const letIn = await keepServiceWorkersOut(context, sim.reported);
  return async () => {
    await letIn();
    await context.unroute(match, handler);
  };
}

async function answer(route: Route, sim: Simulation): Promise<void> {
  const request = route.request();
  const url = request.url();
  const method = request.method().toUpperCase();
  const rule = sim.rules.find((r) => (r.method === undefined || r.method === method) && r.matches(url));
  try {
    if (!rule) return await route.fallback();
    if (sim.signedIn && rule.response?.body?.length && SITE_CODE.has(request.resourceType())) {
      sim.withheld.add(rule);
      return await route.fallback();
    }
    if (!sim.offline) {
      answered.add(request);
      count(sim, rule, method);
      if (rule.delayMs > 0) await new Promise<void>((resolve) => void setTimeout(resolve, rule.delayMs).unref());
    }
    if (sim.offline) return await route.abort("internetdisconnected");
    return await (rule.response ? route.fulfill(rule.response) : route.abort("connectionfailed"));
  } catch (err) {
    // The page, or the browser, was closed meanwhile.
    log.debug({ err: err instanceof Error ? err.message : String(err) }, "a request was not answered");
  }
}

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

function count(sim: Simulation, rule: Rule, asked: string): void {
  // A page can make a method up, and the reply does not repeat what a page wrote.
  const method = METHODS.has(asked) || asked === rule.method ? asked : "other";
  const entry = sim.given.find((g) => g.rule === rule && g.method === method);
  if (entry) entry.count++;
  else sim.given.push({ rule, method, count: 1 });
}

/** Let no page start a service worker, and let every request go past those there are. Returns what ends it. */
async function keepServiceWorkersOut(context: BrowserContext, reported: Set<Page>): Promise<() => Promise<void>> {
  // Never answered, as when the browser is slow: a page that is told no may
  // report an error the site does not have.
  const noStart = await context.addInitScript(() => {
    if (navigator.serviceWorker) navigator.serviceWorker.register = () => new Promise(() => {});
  });
  const pass = async (page: Page): Promise<void> => {
    try {
      const cdp = await connectionTo(page);
      reported.add(page);
      await cdp.send("Network.enable");
      await cdp.send("Network.setBypassServiceWorker", { bypass: true });
    } catch (err) {
      log.debug({ err: err instanceof Error ? err.message : String(err) }, "a page was closed before its service worker was passed by");
    }
  };
  context.on("page", pass);
  await Promise.all(context.pages().map(pass));
  return async () => {
    context.off("page", pass);
    const letBack = async (page: Page): Promise<void> => void (await (await connectionTo(page)).send("Network.setBypassServiceWorker", { bypass: false }));
    await Promise.allSettled([noStart.dispose(), ...[...reported].map(letBack)]);
  };
}

/** Take every page of `context` offline, the rules included, or back online. */
export async function setOffline(context: BrowserContext, offline: boolean): Promise<void> {
  const sim = simulationOf(context);
  if (sim.offline === offline) return;
  // Before the browser is told, so that no rule answers in between.
  if (offline) sim.offline = true;
  for (const page of sim.speeds.keys()) if (page.isClosed()) sim.speeds.delete(page);
  await Promise.all([context.setOffline(offline), ...[...sim.speeds].map(([page, speed]) => sendSpeed(page, speed, offline))]);
  sim.offline = offline;
  await switchOff(sim);
}

const FULL_SPEED = NETWORK_PROFILES.broadband!;

/**
 * Switch off what rules and speeds that have ended still have on. Not while
 * the pages are offline: the browser would tell them that they are online.
 */
async function switchOff(sim: Simulation): Promise<void> {
  if (sim.offline) return;
  for (const [page, speed] of sim.speeds) if (speed === FULL_SPEED) sim.speeds.delete(page);
  if (sim.remove) return;
  const pages = [...sim.reported];
  sim.reported.clear();
  await Promise.allSettled(
    pages.map(async (page) => {
      await (await connectionTo(page)).send("Network.disable");
      // That ended the speed it holds, too.
      const speed = sim.speeds.get(page);
      if (speed) await sendSpeed(page, speed, false);
    }),
  );
}

/** Load `page` at the speed of `profile`. Returns what ends it. */
export async function emulateSpeed(context: BrowserContext, page: Page, profile: NetworkProfile): Promise<() => Promise<void>> {
  const sim = simulationOf(context);
  const load = async (speed: NetworkProfile): Promise<void> => {
    sim.speeds.set(page, speed);
    await sendSpeed(page, speed, sim.offline);
  };
  const stop = (): Promise<void> => load(FULL_SPEED).finally(() => switchOff(sim));
  try {
    await load(profile);
  } catch (err) {
    await stop().catch(() => undefined);
    throw err;
  }
  return stop;
}

async function sendSpeed(page: Page, profile: NetworkProfile, offline: boolean): Promise<void> {
  await (await connectionTo(page)).send("Network.emulateNetworkConditions", {
    offline: offline || profile.offline,
    downloadThroughput: profile.downloadThroughput,
    uploadThroughput: profile.uploadThroughput,
    latency: profile.latency,
  });
}

// ── The reply ──────────────────────────────────────────────────────────

/** The rules in use, each as `<method> <url> → <answer>`. All of it is the caller's own text. */
export interface MocksReport {
  /** Every rule, in order. */
  active: string[];
  /** What the rules answered, by rule and method. */
  used: Array<{ rule: string; method: string; count: number }>;
  /** The rules that answered nothing. */
  unused: string[];
  /** The rules that a page, script or style sheet matched, which only the site gives in a browser with a saved sign-in. */
  withheld?: string[];
}

export interface SimulationReport {
  mocks?: MocksReport;
  /** The browser is offline. */
  offline?: true;
}

/** What is simulated in `context`, and what the rules answered since this was last asked. */
export function takeSimulation(context: BrowserContext): SimulationReport {
  const sim = simulations.get(context);
  if (!sim) return {};
  const { given, rules } = sim;
  sim.given = [];
  const withheld = [...sim.withheld].map((r) => r.text);
  sim.withheld.clear();
  const used = new Set(given.map((g) => g.rule));
  return {
    ...(rules.length > 0
      ? {
          mocks: {
            active: rules.map((r) => r.text),
            used: rules.flatMap((r) => given.filter((g) => g.rule === r).map(({ method, count: n }) => ({ rule: r.text, method, count: n }))),
            unused: rules.filter((r) => !used.has(r)).map((r) => r.text),
            ...(withheld.length > 0 ? { withheld } : {}),
          },
        }
      : {}),
    ...(sim.offline ? { offline: true as const } : {}),
  };
}

/** The same as a line or two after the result, so that made-up data is not taken for the site's; null when nothing is simulated. */
export function simulationText({ mocks, offline }: SimulationReport, { inSession }: { inSession: boolean }): string | null {
  const lines: string[] = [];
  if (mocks) {
    const times = (n: number): string => `(${n} ${n === 1 ? "time" : "times"})`;
    const answers = mocks.used.map(({ rule, method, count: n }) => `${rule.startsWith(`${method} `) ? "" : `${method} `}${rule} ${times(n)}`);
    lines.push(`Simulated: ${answers.join("; ") || "nothing"}.`);
    if (mocks.unused.length > 0) lines.push(`Not used: ${mocks.unused.join("; ")}.`);
    if (mocks.withheld) {
      lines.push(
        `The site answered itself, not ${mocks.withheld.join("; ")}: with a saved sign-in, pages, scripts and style sheets come from the site only. Use a session without \`profile\` for that.`,
      );
    }
    lines.push(
      "PixelCheck gave these answers, not the server. Service workers are off while there are rules." +
        (inSession ? " The rules stay in this session until a call passes other `mocks`, or [] for none." : ""),
    );
  }
  if (offline) {
    lines.push(`Offline: the browser has no network connection${inSession ? " until a call passes `offline: false`" : ""}.`);
  }
  return lines.length > 0 ? lines.join("\n") : null;
}
