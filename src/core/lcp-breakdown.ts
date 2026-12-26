/**
 * Where the time to a page's largest contentful paint (LCP) went.
 *
 * One load of a page is read with `readLoadTimings` from the browser's own
 * timing entries: the element the browser counts as the largest, the file
 * it shows, every request, and the scripts of the frames that took more
 * than 50 ms. `lcpBreakdown` makes the report from the loads read.
 *
 * The time is split in four, as Chrome's DevTools and the web-vitals
 * library split it:
 *
 *   first byte     until the server's answer starts: redirects, the
 *                  connection and the server's own work
 *   load delay     until the element's file is asked for
 *   load duration  until the file has arrived
 *   render delay   until the element is on the screen
 *
 * An element without a file (text, mostly) has no load delay or duration:
 * all of its time after the first byte is render delay. The four are of one
 * load and add up to its LCP, so the report is of the load in the middle,
 * not of the middle of each part.
 */

import type { Page } from "playwright";

import { withinReadLimit } from "./page-read-limit.js";
import { redactUrl } from "./url-redaction.js";

/** Requests and scripts that took less are not reported as slow. */
const SLOW_MS = 50;
const SLOW_MAX = 5;
const URL_MAX = 300;
const SELECTOR_MAX = 160;

export const LCP_PARTS = ["first_byte", "load_delay", "load_duration", "render_delay"] as const;
export type LcpPart = (typeof LCP_PARTS)[number];

/** Mirrors `LcpBreakdownSchema` in result-schema.ts. */
export interface LcpBreakdown {
  loads: number;
  lcp_ms: number;
  lcp_ms_of_loads: number[];
  element?: string;
  url?: string;
  first_byte_ms?: number;
  load_delay_ms?: number;
  load_duration_ms?: number;
  render_delay_ms?: number;
  slowest_part?: LcpPart;
  slow: SlowItem[];
  note: string;
}

export interface SlowItem {
  kind: "script" | "request";
  url: string;
  ms: number;
  blocks_rendering?: true;
}

interface TimedRequest {
  url: string;
  start: number;
  /** When the request was sent, 0 when the browser does not say. */
  sent: number;
  end: number;
  blocksRendering: boolean;
}

/** What the browser timed of one load, in ms from its start. */
export interface LoadTimings {
  lcp: number;
  element: string;
  /** The file the element shows; "" when it has none. */
  url: string;
  /** When the answer of the server started; null when the browser does not say. */
  firstByte: number | null;
  /** The end of the page's `load` event; 0 before it. */
  loaded: number;
  requests: TimedRequest[];
  scripts: Array<{ url: string; start: number; ms: number }>;
  /** How old the page was when it was read. */
  readAt: number;
}

/**
 * Read the timings of the page's load. Undefined when the browser names no
 * largest paint: a blank page, a browser that does not measure it, or a page
 * that does not answer. Never throws.
 *
 * A picture that comes late can replace the largest paint of a moment ago,
 * so a load that is compared with an earlier one is given as long to get
 * there: with `earlier`, the page is read when it is as old as twice that
 * one's LCP and half a second, or as old as that one was when it was read.
 */
export async function readLoadTimings(page: Page, earlier?: LoadTimings): Promise<LoadTimings | undefined> {
  let raw: unknown;
  try {
    if (earlier) {
      const age = await withinReadLimit(page.evaluate(() => performance.now()), "reading its age");
      const wait = Math.min(earlier.readAt, 2 * earlier.lcp + 500) - age;
      if (wait > 0) await page.waitForTimeout(wait);
    }
    raw = await withinReadLimit(
      page.evaluate(() => {
        // In an array, so that a build that names functions does not wrap
        // them in a helper the page does not have.
        const [entriesOf, nameOf] = [
          (type: string): PerformanceEntry[] => {
            try {
              const observer = new PerformanceObserver(() => undefined);
              observer.observe({ type, buffered: true });
              const entries = observer.takeRecords();
              observer.disconnect();
              return entries;
            } catch {
              return [];
            }
          },
          (element: Element | null): string => {
            const names: string[] = [];
            for (let el = element; el && names.length < 4; el = el.parentElement) {
              const tag = el.tagName.toLowerCase();
              if (el.id) {
                names.unshift(`${tag}#${CSS.escape(el.id)}`);
                break;
              }
              const [first] = el.classList;
              names.unshift(first ? `${tag}.${CSS.escape(first)}` : tag);
            }
            return names.join(" > ");
          },
        ];
        type Paint = PerformanceEntry & { element?: Element | null; url?: string };
        type Frame = PerformanceEntry & { scripts?: Array<PerformanceEntry & { sourceURL?: string }> };
        type Request = PerformanceResourceTiming & { renderBlockingStatus?: string };
        const paint = entriesOf("largest-contentful-paint").at(-1) as Paint | undefined;
        if (!paint) return null;
        const [navigation] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
        return {
          readAt: performance.now(),
          lcp: paint.startTime,
          element: nameOf(paint.element ?? null),
          url: paint.url ?? "",
          firstByte: navigation ? navigation.responseStart : null,
          loaded: navigation ? navigation.loadEventEnd : 0,
          requests: (performance.getEntriesByType("resource") as Request[]).map((r) => ({
            url: r.name,
            start: r.startTime,
            sent: r.requestStart,
            end: r.responseEnd,
            blocksRendering: r.renderBlockingStatus === "blocking",
          })),
          scripts: (entriesOf("long-animation-frame") as Frame[]).flatMap((frame) =>
            (frame.scripts ?? []).map((s) => ({ url: s.sourceURL || location.href, start: s.startTime, ms: s.duration })),
          ),
        };
      }),
      "reading what its load took",
    );
  } catch {
    return undefined;
  }
  return checkedTimings(raw);
}

/** `raw`, which scripts of the page can have changed, with only what has the right type. */
function checkedTimings(raw: unknown): LoadTimings | undefined {
  const r = record(raw);
  if (!isTime(r.lcp) || r.lcp === 0) return undefined;
  return {
    readAt: isTime(r.readAt) ? r.readAt : 0,
    lcp: r.lcp,
    element: text(r.element).slice(0, SELECTOR_MAX),
    url: text(r.url),
    // A page not fetched from a server says 0.
    firstByte: isTime(r.firstByte) && r.firstByte > 0 ? r.firstByte : null,
    loaded: isTime(r.loaded) ? r.loaded : 0,
    requests: list(r.requests).flatMap((item) => {
      const { url, start, sent, end, blocksRendering } = record(item);
      return typeof url === "string" && isTime(start) && isTime(end) && end >= start
        ? [{ url, start, sent: isTime(sent) ? sent : 0, end, blocksRendering: blocksRendering === true }]
        : [];
    }),
    scripts: list(r.scripts).flatMap((item) => {
      const { url, start, ms } = record(item);
      return typeof url === "string" && isTime(start) && isTime(ms) ? [{ url, start, ms }] : [];
    }),
  };
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** The position of the load to report on: the one in the middle by its LCP, and the faster of two. */
export function middleLoad(loads: readonly LoadTimings[]): number {
  const byLcp = loads.map((load, i) => ({ lcp: load.lcp, i })).sort((a, b) => a.lcp - b.lcp);
  return byLcp[Math.floor((byLcp.length - 1) / 2)]?.i ?? -1;
}

/** The report on `loads`, of which there is at least one. */
export function lcpBreakdown(loads: readonly LoadTimings[]): LcpBreakdown {
  const load = loads[middleLoad(loads)];
  if (!load) throw new Error("lcpBreakdown needs the timings of a load");
  const parts = partsOf(load);
  const url = isFile(load.url) ? shownUrl(load.url) : undefined;
  return {
    loads: loads.length,
    lcp_ms: Math.round(load.lcp),
    lcp_ms_of_loads: loads.map((l) => Math.round(l.lcp)),
    ...(load.element ? { element: load.element } : {}),
    ...(url ? { url } : {}),
    ...parts,
    slow: slowOf(load),
    note:
      (loads.length === 1 ? "Measured in 1 load" : `The ${loads.length === 2 ? "faster" : "middle"} of ${loads.length} loads, measured`) +
      " on this machine; not what visitors on other devices and networks get.",
  };
}

/** False for an address that holds the picture itself (`data:`) or one made in the page (`blob:`). */
function isFile(url: string): boolean {
  return /^https?:/i.test(url);
}

/** Whether two addresses are of one file: `#part` is not sent to the server. */
function sameFile(a: string, b: string): boolean {
  return a.split("#", 1)[0] === b.split("#", 1)[0];
}

function shownUrl(url: string): string {
  const shown = redactUrl(url);
  return shown.length > URL_MAX ? `${shown.slice(0, URL_MAX)}…` : shown;
}

type Parts = Pick<LcpBreakdown, "first_byte_ms" | "load_delay_ms" | "load_duration_ms" | "render_delay_ms" | "slowest_part">;

/** The four parts, or nothing when the browser did not time the server's answer or the element's file. */
function partsOf(load: LoadTimings): Parts {
  const { lcp, firstByte } = load;
  if (firstByte === null) return {};
  let asked = firstByte;
  let arrived = firstByte;
  if (isFile(load.url)) {
    const file = load.requests.find((r) => sameFile(r.url, load.url));
    if (!file) return {};
    // Asked for before the page's own answer started, by an early hint.
    asked = Math.max(firstByte, file.sent || file.start);
    arrived = Math.max(asked, file.end);
  }
  // Each moment is rounded, not each part, so that the parts add up. A
  // picture can be drawn before the last of it has arrived.
  const [a, b, c, d] = [firstByte, asked, arrived, lcp].map((at) => Math.round(Math.min(at, lcp))) as [number, number, number, number];
  const ms: Record<LcpPart, number> = { first_byte: a, load_delay: b - a, load_duration: c - b, render_delay: d - c };
  return {
    first_byte_ms: ms.first_byte,
    load_delay_ms: ms.load_delay,
    load_duration_ms: ms.load_duration,
    render_delay_ms: ms.render_delay,
    slowest_part: LCP_PARTS.reduce((most, part) => (ms[part] > ms[most] ? part : most)),
  };
}

/**
 * What else may have held the page up, slowest first: requests that ended
 * before the largest paint, except the one for the element's own file, and
 * scripts by how long they kept the page busy until it had loaded. What
 * came later did not hold it up.
 */
function slowOf(load: LoadTimings): SlowItem[] {
  const requests: SlowItem[] = load.requests
    .filter((r) => r.end <= load.lcp && !sameFile(r.url, load.url) && isFile(r.url))
    .map((r) => ({
      kind: "request",
      url: shownUrl(r.url),
      ms: Math.round(r.end - r.start),
      ...(r.blocksRendering ? { blocks_rendering: true as const } : {}),
    }));
  const busy = new Map<string, number>();
  for (const script of load.scripts) {
    if (script.start > Math.max(load.lcp, load.loaded) || !isFile(script.url)) continue;
    busy.set(script.url, (busy.get(script.url) ?? 0) + script.ms);
  }
  const scripts: SlowItem[] = [...busy].map(([url, ms]) => ({ kind: "script", url: shownUrl(url), ms: Math.round(ms) }));
  return [...requests, ...scripts]
    .filter((item) => item.ms >= SLOW_MS)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, SLOW_MAX);
}
