/**
 * How far each page of a session was covered, worked out from its record
 * alone. Nobody is asked, so an AI that writes about pages it never opened
 * cannot have them listed as seen:
 *
 *   found    a link leads there; it was not opened
 *   tried    it was opened, and did not show what it is for
 *   seen     there are a picture and a summary of it
 *   checked  seen, and something was done on it whose result was waited for
 *
 * A page is as far as its best step took it. Whatever is short of `seen` is
 * not covered, with the reason.
 */
import type { PageProblemKind } from "../block-page.js";
import { SiteScope } from "../session/site-scope.js";
import type { EvidenceStep, Operated, Picture, RecordedEvidence } from "./record.js";

export type CoverageLevel = "found" | "tried" | "seen" | "checked";
export const COVERAGE_LEVELS: readonly CoverageLevel[] = ["checked", "seen", "tried", "found"];

/**
 * - `not_reached`: nobody opened it.
 * - `needs_sign_in`: the site asked for a sign-in instead.
 * - `blocked`: a CAPTCHA, a check of the browser, or a refusal.
 * - `failed`: an error, or nothing on it.
 * - `not_captured`: it opened, but there is no picture with a summary of it.
 */
export type NotCoveredReason = "not_reached" | "needs_sign_in" | "blocked" | "failed" | "not_captured";

export interface PageCoverage {
  address: string;
  level: CoverageLevel;
  title?: string;
  /** Addresses that only led here. */
  also_at?: string[];
  /** The link it was first seen as. */
  found_on?: { page: string; text: string; step: string };
  /** The steps it was open in. */
  steps: string[];
  pictures: Array<Picture & { step: string }>;
  headings?: string[];
  summary?: string;
  operated?: Array<{ step: string; did: string[]; confirmed_by?: string }>;
  sign_in_form?: true;
  /** Every look at it was with made-up answers of the site, or offline. */
  simulated?: true;
  /** Set unless it was seen. */
  not_covered?: { reason: NotCoveredReason; detail?: string };
}

/** The parts of a record that say how far a page was covered. */
type Walked = Pick<RecordedEvidence, "steps" | "links" | "settings">;

export interface Coverage {
  pages: PageCoverage[];
  /** Sites that links lead to and that were not the subject of the session. */
  other_sites: Array<{ site: string; links: number }>;
}

/** What an attempt to open a page came to when it did not show it. */
interface Failure {
  reason: NotCoveredReason;
  detail?: string;
}

interface Facts {
  steps: Set<string>;
  pictures: PageCoverage["pictures"];
  operated: NonNullable<PageCoverage["operated"]>;
  /** The last good look at it, and whether every one was simulated. */
  look?: EvidenceStep;
  simulated: boolean;
  failure?: Failure;
  leadsTo?: string;
  status?: number | null;
  signInForm: boolean;
}

const IN_THE_WAY: Partial<Record<PageProblemKind, string>> = {
  captcha: "a CAPTCHA",
  bot_check: "a check of the browser",
  blocked: "the site refused this browser",
};

/** An address people sign in at, as far as its words tell. */
function isSignInAddress(address: string): boolean {
  const { hostname, pathname, hash } = new URL(address);
  return /^(?:login|signin|sso|auth|id|accounts?)\./i.test(hostname) || /(?:^|[/_-])(?:log-?in|sign-?in|sso|oauth2?|authorize)(?:[/_.-]|$)/i.test(`${pathname}${hash}`);
}

function failureOf(step: EvidenceStep, status: number | null | undefined): Failure | undefined {
  const inTheWay = step.page_problem && IN_THE_WAY[step.page_problem];
  if (inTheWay) return { reason: "blocked", detail: inTheWay };
  if (status === 401) return { reason: "needs_sign_in", detail: "HTTP 401" };
  if (status === 403 || status === 429) return { reason: "blocked", detail: `HTTP ${status}` };
  if (typeof status === "number" && status >= 400) return { reason: "failed", detail: `HTTP ${status}` };
  if (step.page_problem === "not_loaded") return { reason: "failed", detail: "the page did not load" };
  if (step.page_problem === "blank") return { reason: "failed", detail: "the page was blank" };
  return undefined;
}

/**
 * The coverage of what `evidence` holds. `onDisk` says whether a picture is
 * still what it was; without its picture a page is not seen.
 */
export function coverageOf(evidence: Walked, onDisk: (picture: Picture) => boolean = () => true): Coverage {
  const pages = new Map<string, Facts>();
  const page = (address: string, step: EvidenceStep): Facts => {
    let facts = pages.get(address);
    if (!facts) pages.set(address, (facts = { steps: new Set(), pictures: [], operated: [], simulated: true, signInForm: false }));
    facts.steps.add(step.id);
    return facts;
  };

  for (const step of evidence.steps) {
    for (const { page: at, status, to } of step.opened) {
      const facts = page(at, step);
      // Later answers count: a page that failed once may be back.
      facts.status = status;
      facts.leadsTo = to;
      facts.failure = to === undefined ? failureOf({ ...step, page_problem: undefined }, status) : undefined;
      if (to === undefined && status === null) facts.failure = { reason: "failed", detail: step.error ?? "no answer" };
    }
    for (const at of step.passed) page(at, step);
    for (const at of step.asked) {
      const known = pages.has(at);
      const facts = page(at, step);
      if (!known && step.page === undefined) facts.failure = { reason: "failed", ...(step.error !== undefined ? { detail: step.error } : {}) };
    }
    for (const { from, to } of step.led) page(from, step).leadsTo ??= to;
    for (const done of step.operated) page(done.page, step).operated.push(operatedIn(step, done));
    for (const picture of step.more) if (picture.page !== undefined && onDisk(picture)) page(picture.page, step).pictures.push({ ...picture, step: step.id });

    if (step.page === undefined) continue;
    const facts = page(step.page, step);
    facts.signInForm ||= step.sign_in_form;
    const failure = failureOf(step, facts.status);
    if (failure) facts.failure = failure;
    const picture = step.capture;
    const there = picture !== undefined && onDisk(picture);
    if (there) facts.pictures.push({ ...picture, step: step.id });
    if (!failure && there && step.summary !== undefined) {
      facts.look = step;
      facts.simulated &&= step.simulated;
    } else if (!failure && picture !== undefined && !there) {
      facts.failure = { reason: "not_captured", detail: "its screenshot is no longer on disk as it was taken" };
    }
  }

  return { pages: listed(evidence, pages), other_sites: otherSites(evidence, pages) };
}

function operatedIn(step: EvidenceStep, { did, confirmed_by }: Operated): NonNullable<PageCoverage["operated"]>[number] {
  return { step: step.id, did, ...(confirmed_by !== undefined ? { confirmed_by } : {}) };
}

/** The sites the session is about: those its calls gave addresses on, and those it was kept to. */
function isSubject(evidence: Walked): (address: string) => boolean {
  const asked = new Set(evidence.steps.flatMap((s) => s.asked).map((address) => new URL(address).origin));
  const { sites } = evidence.settings;
  const scope = sites && new SiteScope(sites);
  return (address) => asked.has(new URL(address).origin) || scope?.allows(address) === true;
}

function listed(evidence: Walked, pages: Map<string, Facts>): PageCoverage[] {
  const isTheirs = isSubject(evidence);
  const signIn = (address: string): boolean => pages.get(address)?.signInForm === true || isSignInAddress(address);
  /** Where a page that only leads on ends. */
  const endOf = (address: string): string => {
    const been = new Set([address]);
    for (let at = address; ; ) {
      const next = pages.get(at)?.leadsTo;
      if (next === undefined || been.has(next)) return at;
      been.add((at = next));
    }
  };
  const alsoAt = new Map<string, string[]>();
  const list: PageCoverage[] = [];

  for (const [address, facts] of pages) {
    const end = endOf(address);
    const ledAway = end !== address && facts.look === undefined;
    if (ledAway && !(signIn(end) && !signIn(address)) && pages.has(end)) {
      alsoAt.set(end, [...(alsoAt.get(end) ?? []), address]);
      continue;
    }
    list.push(described(address, facts, evidence, ledAway ? { reason: "needs_sign_in", detail: `it led to ${end}` } : facts.failure));
  }
  for (const [address, { page, text, step }] of evidence.links) {
    if (pages.has(address) || !isTheirs(address)) continue;
    list.push({ address, level: "found", found_on: { page, text, step }, steps: [], pictures: [], not_covered: { reason: "not_reached" } });
  }
  return list.map((p) => (alsoAt.has(p.address) ? { ...p, also_at: alsoAt.get(p.address)! } : p));
}

function described(address: string, facts: Facts, evidence: Walked, failure: Failure | undefined): PageCoverage {
  const { look, operated, pictures, steps, signInForm, simulated } = facts;
  const link = evidence.links.get(address);
  const level: CoverageLevel = look === undefined ? "tried" : operated.some((o) => o.confirmed_by !== undefined) ? "checked" : "seen";
  return {
    address,
    level,
    ...(look && look.title !== "" ? { title: look.title } : {}),
    ...(link ? { found_on: { page: link.page, text: link.text, step: link.step } } : {}),
    steps: [...steps],
    pictures,
    ...(look ? { headings: look.headings, summary: look.summary } : {}),
    ...(operated.length > 0 ? { operated } : {}),
    ...(signInForm ? { sign_in_form: true as const } : {}),
    ...(look && simulated ? { simulated: true as const } : {}),
    ...(look ? {} : { not_covered: failure ?? { reason: "not_captured", detail: "it was open, but no call ended there with a screenshot and a summary" } }),
  };
}

function otherSites(evidence: Walked, pages: Map<string, Facts>): Coverage["other_sites"] {
  const isTheirs = isSubject(evidence);
  const sites = new Map<string, number>();
  for (const address of evidence.links.keys()) {
    if (pages.has(address) || isTheirs(address)) continue;
    const { host } = new URL(address);
    sites.set(host, (sites.get(host) ?? 0) + 1);
  }
  return [...sites].map(([site, links]) => ({ site, links })).sort((a, b) => b.links - a.links);
}
