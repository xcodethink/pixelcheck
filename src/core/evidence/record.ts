/**
 * What each session did and saw, for its export (export.ts).
 *
 * Every session is recorded, since an AI finds out that it wants the export
 * when the walk is over. That costs no file: the record is in memory, and of
 * the pictures it keeps the names of the files that `see` and `act` write
 * anyway. It is gone when the server stops, and has the limits in
 * {@link LIMITS}.
 *
 * A step is what the audit's recorder makes of a call (caller-audit), and
 * besides it what the browser said while the call ran (watch.ts). Nothing is
 * recorded between two calls, so nothing of what a person does in the browser
 * after a `handoff`.
 */
import { described, stepOf, type RecordedCall, type RecordedResult } from "../caller-audit/recorder.js";
import type { AuditStep } from "../caller-audit/store.js";
import { secretsInAddress } from "../codegen/redact-values.js";
import { clipText } from "../error-text.js";
import type { SessionLease } from "../session/index.js";
import { secretMask } from "../test-runner/secret-values.js";
import { redactText } from "../url-redaction.js";
import { callAddress, NO_NAMES, pageAddress, queryNames, type FieldNames } from "./addresses.js";

/** What is kept of one session, and of how many sessions. */
export const LIMITS = { steps: 500, links: 2_000, requests: 1_000, sessions: 10 } as const;
export const LINK_TEXT_MAX = 100;
const SUMMARY_MAX = 10_000;
const SECRETS_KEPT = 200;
/** Below this a value in an address is too short to be looked for in every text. */
const TOKEN_MIN = 8;

/** A document a tab asked for. */
export interface OpenedDocument {
  url: string;
  /** Null when no answer came. */
  status: number | null;
  /** Where the answer sent the tab. */
  to?: string;
  /** A form was sent there. */
  sent?: true;
}

/** A link of the page, as the page has it. */
export interface PageLink {
  url: string;
  text: string;
}

/** A call of the page to a server, without a value of it but in `url`, which is kept as {@link callAddress} gives it. */
export interface SeenRequest {
  method: string;
  url: string;
  status: number | null;
  sends?: FieldNames;
  returns?: FieldNames;
  /** A rule of the caller answered it, not the server. */
  mocked?: boolean;
}

/** What the browser said while a call ran. */
export interface Observed {
  documents: OpenedDocument[];
  links: PageLink[];
  requests: SeenRequest[];
  /** The page the call ended on asks for a password. */
  signInForm: boolean;
}

/** The parts of a `see` or `act` result that a step of the evidence is made of. */
export interface EvidenceResult extends RecordedResult {
  dom: { headings: string[]; summary: string } | null;
  zoom?: unknown;
  steps?: ReadonlyArray<{
    type: string;
    status: string;
    navigated_to?: string;
    screenshot?: { path: string; sha256: string };
    output?: unknown;
  }>;
  mocks?: { active: readonly string[] };
  offline?: true;
}

/** A picture that is on disk already. */
export interface Picture {
  file: string;
  sha256: string;
  /** The page it is of, as far as known. */
  page?: string;
}

/** What was done on one page in one call. */
export interface Operated {
  page: string;
  did: string[];
  /** The step that showed the result. */
  confirmed_by?: string;
}

export interface EvidenceStep extends Omit<AuditStep, "url" | "screenshot" | "screenshot_sha256"> {
  /** Where the call ended. Undefined for an empty tab. */
  page?: string;
  /** The addresses the call gave. */
  asked: string[];
  opened: Array<{ page: string; status: number | null; to?: string }>;
  /** Addresses that were asked for, and where the tab was then: a page can lead on by a script, which no answer tells. */
  led: Array<{ from: string; to: string }>;
  /** Pages it was on besides these, such as those a script changed the address to. */
  passed: string[];
  operated: Operated[];
  /** The picture of the page it ended on. */
  capture?: Picture;
  /** Pictures its steps took, and a close-up. */
  more: Picture[];
  headings: string[];
  /** The headings and controls of the page. Absent when they were not read. */
  summary?: string;
  sign_in_form: boolean;
  /** Answers of the site were made up by rules of the caller, or the browser was offline. */
  simulated: boolean;
}

/** All calls to one place with one answer. */
export interface NetworkCall {
  method: string;
  address: string;
  status: number | null;
  query: string[];
  sends: string[];
  returns: string[];
  names_left_out: number;
  first_seen: string;
  times: number;
  mocked?: true;
}

export interface FoundLink {
  text: string;
  /** The page it is on. */
  page: string;
  step: string;
}

/** Steps of `act` that do something to the page. */
const OPERATIONS: ReadonlySet<string> = new Set(["click", "fill", "fill_secret", "press", "select", "upload", "drag", "act"]);

/** The page of the tab the steps go on in, as a `tab` step lists them. */
function currentTab(output: unknown): string | undefined {
  const tabs = (output as { tabs?: unknown } | undefined)?.tabs;
  const current = Array.isArray(tabs) ? (tabs as Array<{ url?: unknown; current?: unknown }>).find((t) => t.current === true) : undefined;
  return typeof current?.url === "string" ? pageAddress(current.url) : undefined;
}

/** Where a tab that asked for `page` came to first, over the answers that sent it on. */
function endOf(page: string, opened: EvidenceStep["opened"]): string {
  let at = page;
  for (const { page: from, to } of opened) {
    if (from !== at) continue;
    if (to === undefined) return at;
    at = to;
  }
  return at;
}

/** Go through the steps of a call from page to page: what was done where, and which picture is of what. */
function walk(
  steps: readonly unknown[],
  worksOn: RecordedCall["worksOn"],
  results: NonNullable<EvidenceResult["steps"]>,
  start: string | undefined,
): Pick<EvidenceStep, "operated" | "passed" | "led"> & { pictures: Picture[] } {
  let here = start;
  const led: EvidenceStep["led"] = [];
  const operated: Operated[] = [];
  const passed: string[] = [];
  const pictures: Picture[] = [];
  /** What was done and is waiting for a sign that it worked. */
  let open: Operated[] = [];
  results.forEach((result, i) => {
    const ok = result.status === "ok";
    const { type } = result;
    if (result.screenshot) pictures.push({ file: result.screenshot.path, sha256: result.screenshot.sha256, ...(here !== undefined ? { page: here } : {}) });
    // Whatever these lead to says nothing about what was done before.
    if (type === "goto" || type === "back" || type === "tab") open = [];
    if (ok && here !== undefined && OPERATIONS.has(type)) {
      const last = open.at(-1);
      if (last?.page === here) last.did.push(described(steps[i], worksOn?.get(i)));
      else {
        const done: Operated = { page: here, did: [described(steps[i], worksOn?.get(i))] };
        operated.push(done);
        open.push(done);
      }
    }
    if (ok && type === "wait_for") {
      for (const done of open) done.confirmed_by = described(steps[i], worksOn?.get(i));
      open = [];
    }
    if (type === "tab" && ok) here = currentTab(result.output);
    if (result.navigated_to !== undefined) here = pageAddress(result.navigated_to);
    if (here === undefined) return;
    passed.push(here);
    const asked = type === "goto" && ok ? gotoAddress(steps[i]) : undefined;
    if (asked !== undefined && asked !== here) led.push({ from: asked, to: here });
  });
  return { operated, passed: [...new Set(passed)], led, pictures };
}

function gotoAddress(step: unknown): string | undefined {
  const { type, url } = (step ?? {}) as { type?: unknown; url?: unknown };
  return type === "goto" && typeof url === "string" ? pageAddress(url) : undefined;
}

/** What a session did and saw, up to a moment. */
export interface RecordedEvidence {
  session: string;
  settings: { sites?: readonly string[] };
  steps: readonly EvidenceStep[];
  links: ReadonlyMap<string, FoundLink>;
  requests: readonly NetworkCall[];
  interruptions: readonly string[];
  left_out: { steps: number; links: number; requests: number };
}

/** The record of one session. */
export class SessionEvidence {
  readonly steps: EvidenceStep[] = [];
  /** The links that were seen, by the page they lead to. */
  readonly links = new Map<string, FoundLink>();
  readonly requests = new Map<string, NetworkCall>();
  /** Why the browser was not the same one all the way, or not in the AI's hands. */
  readonly interruptions: string[] = [];
  /** What the limits kept out. */
  readonly left_out = { steps: 0, links: 0, requests: 0 };
  private readonly secrets = new Set<string>();
  private readonly typedValues = new Set<string>();

  constructor(
    readonly session: string,
    readonly settings: { sites?: readonly string[] } = {},
  ) {}

  /** A step typed `value`. It is kept to be taken out of the export, and for nothing else. */
  typed(value: string, secret: boolean): void {
    if (value.trim() === "") return;
    this.typedValues.add(value.trim().toLowerCase());
    // Shorter ones are in every text.
    if (secret && value.length >= 4) this.secrets.add(value);
  }

  /** Keep the tokens in `urls` in mind: a page can show in its text what it has in an address. */
  private watchFor(urls: readonly string[]): void {
    for (const url of urls) {
      if (this.secrets.size >= SECRETS_KEPT) return;
      for (const secret of secretsInAddress(url)) if (secret.length >= TOKEN_MIN) this.secrets.add(secret);
    }
  }

  /** Takes the secrets that were typed or are in an address, and those with the shape of one, out of a text. */
  mask(): (text: string) => string {
    return this.secrets.size > 0 ? secretMask([...this.secrets]) : redactText;
  }

  /** The browser is another one from here on, or was out of the AI's hands. */
  interrupted(why: string): void {
    if (this.steps.length > 0) this.interruptions.push(`Before s${this.steps.length + this.left_out.steps + 1}: ${why}`);
  }

  /** Add a finished call. */
  add(call: RecordedCall, result: EvidenceResult, seen: Observed, now = new Date()): void {
    if (this.steps.length >= LIMITS.steps) {
      this.left_out.steps++;
      return;
    }
    const id = `s${this.steps.length + 1}`;
    this.watchFor([result.url_final, ...[...seen.documents, ...seen.requests].map((s) => s.url)]);
    const step: Omit<ReturnType<typeof stepOf>, "url"> & { url?: string } = stepOf(call, result, now);
    delete step.url;
    const opened = seen.documents.flatMap(({ url, status, to, sent }) => {
      const page = pageAddress(url);
      const next = to === undefined ? undefined : pageAddress(to);
      // The answer to a form that leads on is not what is at that address.
      return page === undefined || (sent && next !== undefined) ? [] : [{ page, status, ...(next !== undefined ? { to: next } : {}) }];
    });
    const given: readonly unknown[] = Array.isArray(call.steps) ? call.steps : [];
    const address = typeof call.url === "string" ? pageAddress(call.url) : undefined;
    const asked = [address, ...given.map(gotoAddress)].filter((a) => a !== undefined);
    const page = result.screenshot || result.dom ? pageAddress(result.url_final) : undefined;
    const steps = result.steps ?? [];
    const start = this.startOf(address, steps, opened, page);
    const { operated, passed, led, pictures } = walk(given, call.worksOn, steps, start);
    if (address !== undefined && start !== undefined && start !== address) led.unshift({ from: address, to: start });
    const shot = result.screenshot ? { file: result.screenshot.path, sha256: result.screenshot.sha256, ...(page !== undefined ? { page } : {}) } : undefined;
    const closeUp = result.zoom !== undefined && result.zoom !== null;
    this.steps.push({
      id,
      ...step,
      ...(page !== undefined ? { page } : {}),
      asked,
      opened,
      led,
      passed,
      operated,
      ...(shot && !closeUp ? { capture: shot } : {}),
      more: [...pictures, ...(shot && closeUp ? [shot] : [])],
      headings: result.dom?.headings ?? [],
      ...(result.dom ? { summary: clipText(result.dom.summary, SUMMARY_MAX) } : {}),
      sign_in_form: seen.signInForm,
      simulated: (result.mocks?.active.length ?? 0) > 0 || result.offline === true,
    });
    if (page !== undefined) this.addLinks(seen.links, page, id);
    for (const request of seen.requests) this.addRequest(request, id);
  }

  /** The page the first step of a call worked on. `address` is the one the call opened. */
  private startOf(
    address: string | undefined,
    steps: NonNullable<EvidenceResult["steps"]>,
    opened: EvidenceStep["opened"],
    end: string | undefined,
  ): string | undefined {
    // Without a url the call goes on where the last one ended.
    if (address === undefined) return this.steps.at(-1)?.page;
    const stayed = !steps.some((s) => s.navigated_to !== undefined || s.type === "tab");
    return stayed && end !== undefined ? end : endOf(address, opened);
  }

  addLinks(links: readonly PageLink[], page: string, step: string): void {
    for (const { url, text } of links) {
      const to = pageAddress(url);
      if (to === undefined || this.links.has(to)) continue;
      if (this.links.size >= LIMITS.links) this.left_out.links++;
      else {
        this.links.set(to, { text, page, step });
        this.watchFor([url]);
      }
    }
  }

  /** The record as it is now. The next call can end while an export reads the pictures of the ones before it. */
  snapshot(): RecordedEvidence {
    const { session, settings } = this;
    return {
      session,
      settings,
      steps: [...this.steps],
      links: new Map(this.links),
      requests: [...this.requests.values()].map((r) => ({ ...r })),
      interruptions: [...this.interruptions],
      left_out: { ...this.left_out },
    };
  }

  /** Whether the names in the answer to `request` are known. Reading them again would tell nothing new. */
  knowsAnswerOf(request: Pick<SeenRequest, "method" | "url" | "status">): boolean {
    return (this.requests.get(this.keyOf(request))?.returns.length ?? 0) > 0;
  }

  private keyOf({ method, url, status }: Pick<SeenRequest, "method" | "url" | "status">): string {
    return `${method} ${status} ${callAddress(url, this.typedValues)}`;
  }

  addRequest(request: SeenRequest, step: string): void {
    const key = this.keyOf(request);
    const { method, url, status, sends = NO_NAMES, returns = NO_NAMES, mocked } = request;
    let call = this.requests.get(key);
    if (!call) {
      if (this.requests.size >= LIMITS.requests) {
        this.left_out.requests++;
        return;
      }
      call = { method, address: callAddress(url, this.typedValues), status, query: [], sends: [], returns: [], names_left_out: 0, first_seen: step, times: 0, ...(mocked ? { mocked: true as const } : {}) };
      this.requests.set(key, call);
    }
    const query = queryNames(url);
    const together = (a: string[], b: string[]): string[] => [...new Set([...a, ...b])].sort();
    call.times++;
    call.query = together(call.query, query.names);
    call.sends = together(call.sends, sends.names);
    call.returns = together(call.returns, returns.names);
    call.names_left_out = Math.max(call.names_left_out, query.left_out + sends.left_out + returns.left_out);
  }
}

/** By session name, the one used last at the end. */
const records = new Map<string, SessionEvidence>();

/** The codes that say that the last browser did not end at the caller's wish. */
const ENDED_BY_ITSELF: ReadonlySet<string> = new Set(["session_lost", "session_idle_closed", "session_evicted"]);

/** The record a call in the session of `lease` belongs to: a new one when its caller had closed the session before. */
export function evidenceFor({ session, opened, notices, settings }: Pick<SessionLease, "session" | "opened" | "notices" | "settings">): SessionEvidence {
  const ended = opened ? notices.find((n) => ENDED_BY_ITSELF.has(n.code)) : undefined;
  const known = records.get(session);
  const evidence = known && (!opened || ended) ? known : new SessionEvidence(session, { sites: settings.sites });
  if (ended) evidence.interrupted(ended.text);
  records.delete(session);
  records.set(session, evidence);
  for (const name of records.keys()) {
    if (records.size <= LIMITS.sessions) break;
    records.delete(name);
  }
  return evidence;
}

/** The record of the session `name`, also after it was closed. */
export function evidenceOf(name: string): SessionEvidence | undefined {
  return records.get(name);
}

/** The sessions something is recorded of. */
export function recordedSessions(): string[] {
  return [...records.keys()];
}

/** For tests: begin without any. */
export function forgetEvidence(): void {
  records.clear();
}
