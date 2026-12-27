/**
 * WhiteboxCollector — passive observer that gathers white-box audit data
 * from a single Playwright BrowserContext + main Page over the lifetime
 * of one primitive call (see / act / extract / compare).
 *
 * Per ADR-034, the collector runs ALWAYS — no short-circuit
 * on success path. Listeners are zero-cost (just register on browser
 * events); the actual serialization happens in `collect()` at the end
 * of the primitive's run, by which time all events are accumulated.
 *
 * Four dimensions:
 *   1. Popups — secondary windows opened via window.open() / OAuth /
 *      SSO / share dialogs. Tracked via `context.on('page')`.
 *   2. Network — every request + response + failure on the main page.
 *      Tracked via `page.on('request' | 'response' | 'requestfailed')`.
 *   3. Cookies — `BrowserContext.cookies()` snapshot at collect() time.
 *   4. Storage — `localStorage` + `sessionStorage` snapshot via
 *      `page.evaluate()` at collect() time.
 *
 * Privacy: the result goes to the calling model and its transcript, so it
 * carries no session values by default. Every cookie value is
 * `[REDACTED]` (name, domain, path, expiry and flags are kept); every
 * storage value is `[REDACTED:<length>]` and is never read out of the
 * page. Guessing from the name is not enough: `sid`, `connect.sid` and
 * `PHPSESSID` are session cookies whose names contain no keyword.
 * Network and popup addresses pass through {@link redactUrl} and popup
 * text through {@link redactText}, always.
 *
 * Setting `AUDIT_WHITEBOX_RAW_VALUES=1` returns cookie and storage values
 * as earlier versions did: values are given, except under names that
 * match a sensitive substring (password / token / secret / session /
 * api_key / ...), which {@link redactByKey} replaces. It is read from the
 * environment only, never from a tool argument, so a page cannot talk a
 * model into turning it on. The value-substring redaction (registered
 * secrets via {@link redact}) is applied separately by the primitive
 * after `collect()` returns.
 *
 * Resource caps:
 *   - POPUP_CAP = 50 — refuses excess popups (window.open() loops),
 *     eagerly closes the dropped page so it doesn't leak.
 *   - NETWORK_REQUEST_CAP = 500 — caps stored requests.
 *     `truncated_count` reports how many were dropped.
 *   - POPUP_BODY_TEXT_MAX_BYTES = 2_000 — caps per-popup body text.
 *   - STORAGE_VALUE_MAX_BYTES = 2_000 — truncates per-value storage.
 *   - STORAGE_KEY_CAP = 200, STORAGE_KEY_MAX_CHARS = 200 — keys kept per
 *     storage area and characters kept of each key; the key count says how
 *     many there were.
 *   - COOKIE_CAP = 200 — cookies kept; the cookie count is the one kept.
 *   - LIST_POPUPS_CONCURRENCY = 10 — bounds latency of `collect()`'s
 *     popup serialization.
 *
 * The popup-tracking approach is adapted from an earlier browser-automation
 * project, re-implemented to fit PixelCheck's fresh-context-per-primitive
 * architecture rather than that project's persistent session model.
 */

import type { BrowserContext, Page, Request } from "playwright";
import { isMocked } from "./mocks.js";
import { isProxyChallenge } from "./net-guard/challenge.js";
import {
  DEFAULT_SENSITIVE_KEY_PATTERNS,
  isSensitiveKey,
  redactByKey,
} from "./secrets.js";
import { redactText, redactUrl } from "./url-redaction.js";
import { ownTitle, PageNotAnsweringError, withinReadLimit } from "./page-read-limit.js";
import { removableListeners } from "./removable-listeners.js";

// ─────────────────────────────────────────────────────────────
// Caps and constants (exported so primitives + tests can reference them)
// ─────────────────────────────────────────────────────────────

/** Max popups tracked per session. Excess `window.open()` calls are
 *  dropped + eagerly closed to prevent runaway resource use. */
export const POPUP_CAP = 50;

/** Max network requests stored. Excess get counted in
 *  `truncated_count` but their per-entry data is dropped. */
export const NETWORK_REQUEST_CAP = 500;

/** Max bytes of `document.body.innerText` per popup snapshot. */
export const POPUP_BODY_TEXT_MAX_BYTES = 2_000;

/** Max bytes per single storage value before truncation. */
export const STORAGE_VALUE_MAX_BYTES = 2_000;

/** Max keys kept per storage area (localStorage, sessionStorage). A page
 *  can write any number; the `*_keys` count still says how many there were. */
export const STORAGE_KEY_CAP = 200;

/** Max characters kept of one storage key. */
export const STORAGE_KEY_MAX_CHARS = 200;

/** Max cookies kept. */
export const COOKIE_CAP = 200;

/** Concurrency cap for parallel popup serialization in collect(). */
export const LIST_POPUPS_CONCURRENCY = 10;

/** Extra popup text read past the cap so a credential that straddles the
 *  cut is still whole when it is redacted. */
const POPUP_REDACTION_MARGIN = 2_000;

/** Environment variable that makes the collector return cookie and
 *  storage values (debugging only). */
export const WHITEBOX_RAW_VALUES_ENV = "AUDIT_WHITEBOX_RAW_VALUES";

/** Placeholder for a cookie value. */
export const COOKIE_VALUE_REDACTED = "[REDACTED]";

function rawValuesFromEnv(): boolean {
  const v = (process.env[WHITEBOX_RAW_VALUES_ENV] ?? "").toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

// ─────────────────────────────────────────────────────────────
// Output data shapes (mirror the schemas in result-schema.ts)
// ─────────────────────────────────────────────────────────────

export interface PopupSnapshot {
  index: number;
  url: string;
  title: string;
  body_text: string;
  closed: boolean;
  last_seen_url?: string;
  last_seen_title?: string;
}

export interface NetworkRequestEntry {
  url: string;
  method: string;
  resource_type?: string;
  status: number | null;
  duration_ms: number | null;
  size_bytes: number | null;
  from_cache?: boolean;
  /** A rule of the call (`mocks`) answered it; it did not reach the server. */
  mocked?: true;
}

export interface NetworkFailureEntry {
  url: string;
  method: string;
  resource_type?: string;
  error_text: string;
  /** A rule of the call (`mocks`) failed it; it did not reach the server. */
  mocked?: true;
}

export interface NetworkLog {
  request_count: number;
  failure_count: number;
  requests: NetworkRequestEntry[];
  failures: NetworkFailureEntry[];
  truncated_count?: number;
}

export interface CookieData {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  http_only: boolean;
  secure: boolean;
  same_site?: "Strict" | "Lax" | "None";
}

export interface StorageSnapshot {
  local_storage: Record<string, string>;
  session_storage: Record<string, string>;
  local_storage_keys: number;
  session_storage_keys: number;
}

export interface WhiteboxData {
  popups: PopupSnapshot[];
  network: NetworkLog;
  cookies: CookieData[];
  storage: StorageSnapshot;
}

// ─────────────────────────────────────────────────────────────
// Internal request bookkeeping
// ─────────────────────────────────────────────────────────────

/** Per-request state we accumulate from request+response+failure events.
 *  Stored keyed by Playwright's request object identity. */
interface RequestRecord {
  url: string;
  method: string;
  resource_type?: string;
  start_ms: number;
  status: number | null;
  end_ms: number | null;
  size_bytes: number | null;
  from_cache?: boolean;
  failure_text: string | null;
}

// ─────────────────────────────────────────────────────────────
// WhiteboxCollector
// ─────────────────────────────────────────────────────────────

export interface WhiteboxCollectorOptions {
  /** Extra key substrings (case-insensitive) added to
   *  {@link DEFAULT_SENSITIVE_KEY_PATTERNS} for cookie / storage key
   *  redaction. */
  extraSensitiveKeyPatterns?: readonly string[];
  /** Return cookie and storage values (key-name redaction still applies).
   *  Defaults to the `AUDIT_WHITEBOX_RAW_VALUES` environment variable. */
  rawValues?: boolean;
}

export class WhiteboxCollector {
  // popup tracking
  private readonly popups: Page[] = [];
  /** Per-popup last-known URL + title, indexed by popup position.
   *  Used so `collect()` can still report context for closed popups. */
  private readonly popupHistory = new Map<
    number,
    { last_seen_url: string; last_seen_title: string }
  >();
  /** Takes the listeners off again; set while they are on. */
  private listening: Array<{ removeAll(): void }> | undefined;

  // network tracking — keyed by Playwright Request identity
  private readonly requests = new Map<Request, RequestRecord>();
  /** Total requests observed (may exceed NETWORK_REQUEST_CAP). */
  private requestCount = 0;
  /** Total failures observed. */
  private failureCount = 0;

  private readonly sensitiveKeyPatterns: readonly string[];
  private readonly rawValues: boolean;

  constructor(
    private readonly context: BrowserContext,
    private readonly mainPage: Page,
    opts: WhiteboxCollectorOptions = {},
  ) {
    const extra = opts.extraSensitiveKeyPatterns ?? [];
    this.sensitiveKeyPatterns = [
      ...DEFAULT_SENSITIVE_KEY_PATTERNS,
      ...extra,
    ];
    this.rawValues = opts.rawValues ?? rawValuesFromEnv();
  }

  /** Register listeners on the context + main page. Idempotent. */
  attach(): void {
    if (this.listening) return;
    const context = removableListeners(this.context);
    const mainPage = removableListeners(this.mainPage);
    this.listening = [context, mainPage];

    // Popup tracking — captures secondary pages opened by main or by
    // other popups. Listener is attached AFTER mainPage exists so the
    // main page itself isn't counted.
    context.on("page", (p: Page) => {
      if (this.popups.length >= POPUP_CAP) {
        // Eagerly close — prevents resource leak from runaway
        // window.open() loops. Silent: a console.warn would violate
        // PixelCheck's lint:no-console rule. Caps are visible in the
        // resulting truncation: collect() returns popups.length === CAP.
        p.close().catch(() => {});
        return;
      }
      this.popups.push(p);
    });

    // Network — request started.
    mainPage.on("request", (req) => {
      if (this.requestCount >= NETWORK_REQUEST_CAP) {
        // Past cap: still bump counter so `truncated_count` is accurate;
        // but don't store per-entry data.
        this.requestCount++;
        return;
      }
      this.requestCount++;
      this.requests.set(req, {
        url: req.url(),
        method: req.method(),
        resource_type: safeResourceType(req),
        start_ms: Date.now(),
        status: null,
        end_ms: null,
        size_bytes: null,
        failure_text: null,
      });
    });

    // Network — response arrived.
    mainPage.on("response", (resp) => {
      const rec = this.requests.get(resp.request());
      if (!rec) return;
      if (isProxyChallenge(resp)) {
        this.requests.delete(resp.request());
        this.requestCount--;
        return;
      }
      rec.status = resp.status();
      rec.end_ms = Date.now();
      // Best-effort cache signal: Playwright surfaces service-worker
      // hits via fromServiceWorker(). It's a proxy (a SW can also generate
      // responses, not just serve cache) but the only signal available at
      // the network-event layer. When the method is missing on older
      // Playwright builds, leave the field undefined.
      const fromSw = resp.fromServiceWorker?.();
      if (typeof fromSw === "boolean") {
        rec.from_cache = fromSw;
      }
      // size: try Content-Length header (best-effort, may be absent)
      const cl = resp.headers()["content-length"];
      const parsed = cl ? Number(cl) : NaN;
      if (Number.isFinite(parsed) && parsed >= 0) {
        rec.size_bytes = parsed;
      }
    });

    // Network — request failed (DNS / TLS / aborted / etc).
    mainPage.on("requestfailed", (req) => {
      this.failureCount++;
      const rec = this.requests.get(req);
      if (rec) {
        rec.failure_text = req.failure()?.errorText ?? "unknown";
        rec.end_ms = Date.now();
      }
    });
  }

  /**
   * Take the listeners off again, for a browser that stays open after the
   * call. What was gathered until then can still be collected.
   */
  detach(): void {
    for (const target of this.listening ?? []) target.removeAll();
    this.listening = undefined;
  }

  /**
   * Serialize all accumulated data. Apply redaction. Bound concurrency
   * for popup serialization. Caller is expected to invoke this once,
   * after the primitive's main work completes, before context.close().
   */
  async collect(): Promise<WhiteboxData> {
    const [popups, cookies, storage] = await Promise.all([
      this.collectPopups(),
      this.collectCookies(),
      this.collectStorage(),
    ]);
    return {
      popups,
      network: this.serializeNetwork(),
      cookies,
      storage,
    };
  }

  // ── popup collection ────────────────────────────────────────

  private async collectPopups(): Promise<PopupSnapshot[]> {
    const out: PopupSnapshot[] = new Array(this.popups.length);
    for (let start = 0; start < this.popups.length; start += LIST_POPUPS_CONCURRENCY) {
      const end = Math.min(start + LIST_POPUPS_CONCURRENCY, this.popups.length);
      const batch = await Promise.all(
        this.popups
          .slice(start, end)
          .map((p, offset) => this.snapshotPopup(p, start + offset)),
      );
      for (const snap of batch) out[snap.index] = snap;
    }
    return out;
  }

  private async snapshotPopup(p: Page, index: number): Promise<PopupSnapshot> {
    if (p.isClosed()) {
      const cached = this.popupHistory.get(index);
      return {
        index,
        url: "",
        title: "",
        body_text: "",
        closed: true,
        last_seen_url: cached ? redactUrl(cached.last_seen_url) : undefined,
        last_seen_title: cached ? redactText(cached.last_seen_title) : undefined,
      };
    }
    // Best-effort: give popup time to navigate past about:blank, then read state.
    await p
      .waitForLoadState("domcontentloaded", { timeout: 3_000 })
      .catch(() => {});
    const url = p.url();
    // A popup that does not answer has no title or text to give; its body
    // is not asked for once its title went unanswered.
    let answering = true;
    const title = await withinReadLimit(ownTitle(p), "reading a popup's title").catch((err: unknown) => {
      if (err instanceof PageNotAnsweringError) answering = false;
      return "";
    });
    const bodyText = answering
      ? await withinReadLimit(
          p.evaluate((cap: number) => {
            const t = document.body?.innerText ?? "";
            return t.length > cap ? t.slice(0, cap) : t;
          }, POPUP_BODY_TEXT_MAX_BYTES + POPUP_REDACTION_MARGIN),
          "reading a popup's text",
        ).catch(() => "")
      : "";
    // Snapshot for "what was this popup?" reconstruction once it closes.
    // Skip caching about:blank — the popup may still navigate elsewhere.
    if (url && url !== "about:blank") {
      this.popupHistory.set(index, {
        last_seen_url: url,
        last_seen_title: title,
      });
    }
    return {
      index,
      url: redactUrl(url),
      title: redactText(title),
      body_text: redactText(bodyText).slice(0, POPUP_BODY_TEXT_MAX_BYTES),
      closed: false,
    };
  }

  // ── network serialization ───────────────────────────────────

  private serializeNetwork(): NetworkLog {
    const requests: NetworkRequestEntry[] = [];
    const failures: NetworkFailureEntry[] = [];
    for (const [request, rec] of this.requests) {
      const mocked = isMocked(request) ? { mocked: true as const } : {};
      if (rec.failure_text !== null) {
        failures.push({
          url: redactUrl(rec.url),
          method: rec.method,
          resource_type: rec.resource_type,
          error_text: rec.failure_text,
          ...mocked,
        });
      } else {
        const duration =
          rec.end_ms !== null ? Math.max(0, rec.end_ms - rec.start_ms) : null;
        requests.push({
          url: redactUrl(rec.url),
          method: rec.method,
          resource_type: rec.resource_type,
          status: rec.status,
          duration_ms: duration,
          size_bytes: rec.size_bytes,
          from_cache: rec.from_cache,
          ...mocked,
        });
      }
    }
    const truncatedCount =
      this.requestCount > NETWORK_REQUEST_CAP
        ? this.requestCount - NETWORK_REQUEST_CAP
        : 0;
    const log: NetworkLog = {
      request_count: this.requestCount,
      failure_count: this.failureCount,
      requests,
      failures,
    };
    if (truncatedCount > 0) {
      log.truncated_count = truncatedCount;
    }
    return log;
  }

  // ── cookie collection ───────────────────────────────────────

  private async collectCookies(): Promise<CookieData[]> {
    const raw = (await this.context.cookies().catch(() => [])).slice(0, COOKIE_CAP);
    // Raw mode only: build a map of {name: value} so we can apply
    // redactByKey, then re-zip into the per-cookie shape.
    const redactedValues: Record<string, unknown> = {};
    if (this.rawValues) {
      const valueMap: Record<string, string> = {};
      for (const c of raw) valueMap[c.name] = c.value;
      Object.assign(redactedValues, redactByKey(valueMap, this.sensitiveKeyPatterns));
    }
    return raw.map((c) => ({
      name: c.name,
      value: this.rawValues ? String(redactedValues[c.name] ?? c.value) : COOKIE_VALUE_REDACTED,
      domain: c.domain,
      path: c.path,
      expires: c.expires,
      http_only: c.httpOnly,
      secure: c.secure,
      same_site: c.sameSite as "Strict" | "Lax" | "None" | undefined,
    }));
  }

  // ── storage collection ──────────────────────────────────────

  private async collectStorage(): Promise<StorageSnapshot> {
    // Outside raw mode the page returns only each value's length, so the
    // values never leave the browser. A page that does not answer gives none.
    const raw = await withinReadLimit(this.mainPage
      .evaluate(
        ({ cap, withValues, keyCap }: { cap: number; withValues: boolean; keyCap: number }) => {
          // This callback runs in the page and defines no named function:
          // under tsx, esbuild wraps an arrow function assigned straight to a
          // name in `__name(...)`, which does not exist in the page, and the
          // read would throw (and the catch below report no storage). The
          // helper is an arrow function in an array literal, destructured
          // into a name, which esbuild leaves alone.
          // tests/integration/page-checks-under-tsx.test.ts checks it.
          // Outside raw mode each value is its length, a number: the
          // placeholder is written in Node, so the page cannot write text
          // where a value is said to be redacted. At most `keyCap` keys are
          // read; `count` is how many there were.
          const [dump] = [
            (s: any): { entries: Array<[string, string | number]>; count: number } => {
              const entries: Array<[string, string | number]> = [];
              if (!s) return { entries, count: 0 };
              const count = Number(s.length) || 0;
              for (let i = 0; i < count && entries.length < keyCap; i++) {
                const key = s.key(i);
                if (key === null) continue;
                const v = String(s.getItem(key) ?? "");
                if (!withValues) entries.push([key, v.length]);
                else entries.push([key, v.length > cap ? `${v.slice(0, cap)}[…truncated ${v.length - cap} bytes]` : v]);
              }
              return { entries, count };
            },
          ];
          return {
            local_storage: dump((globalThis as { localStorage?: unknown }).localStorage),
            session_storage: dump((globalThis as { sessionStorage?: unknown }).sessionStorage),
          };
        },
        { cap: STORAGE_VALUE_MAX_BYTES, withValues: this.rawValues, keyCap: STORAGE_KEY_CAP },
      ), "reading its storage")
      .catch(() => null);

    const local = storageArea(raw?.local_storage, this.rawValues, this.sensitiveKeyPatterns);
    const session = storageArea(raw?.session_storage, this.rawValues, this.sensitiveKeyPatterns);
    if (!this.rawValues) {
      return {
        local_storage: local.map,
        session_storage: session.map,
        local_storage_keys: local.count,
        session_storage_keys: session.count,
      };
    }
    return {
      local_storage: redactByKey(local.map, this.sensitiveKeyPatterns) as Record<string, string>,
      session_storage: redactByKey(session.map, this.sensitiveKeyPatterns) as Record<string, string>,
      local_storage_keys: local.count,
      session_storage_keys: session.count,
    };
  }
}

// ─────────────────────────────────────────────────────────────
// Helpers

/**
 * One storage area as the page reported it, checked in Node: the page runs
 * the code that reads it and can answer anything. At most STORAGE_KEY_CAP
 * keys, each cut to STORAGE_KEY_MAX_CHARS characters; outside raw mode each
 * value must be a length, and its placeholder is written here. In raw mode
 * a value whose whole key matches `sensitiveKeyPatterns` is `[REDACTED]`,
 * judged before the key is cut, so a sensitive word past the cut still
 * counts. The count is the number of keys the page said it had, never
 * fewer than those kept.
 */
export function storageArea(
  reported: unknown,
  rawValues: boolean,
  sensitiveKeyPatterns: readonly string[] = [],
): { map: Record<string, string>; count: number } {
  const map: Record<string, string> = {};
  if (typeof reported !== "object" || reported === null) return { map, count: 0 };
  const { entries, count } = reported as { entries?: unknown; count?: unknown };
  if (!Array.isArray(entries)) return { map, count: 0 };
  let kept = 0;
  for (const entry of entries) {
    if (kept >= STORAGE_KEY_CAP) break;
    if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
    const key = entry[0].length > STORAGE_KEY_MAX_CHARS ? `${entry[0].slice(0, STORAGE_KEY_MAX_CHARS)}…` : entry[0];
    const value = entry[1];
    if (rawValues) {
      if (typeof value !== "string") continue;
      if (isSensitiveKey(entry[0], sensitiveKeyPatterns)) map[key] = "[REDACTED]";
      else map[key] = value.length > STORAGE_VALUE_MAX_BYTES * 2 ? value.slice(0, STORAGE_VALUE_MAX_BYTES * 2) : value;
    } else {
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) continue;
      map[key] = `[REDACTED:${value}]`;
    }
    kept++;
  }
  const said = typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : 0;
  return { map, count: Math.max(said, Object.keys(map).length) };
}
// ─────────────────────────────────────────────────────────────

function safeResourceType(req: { resourceType?: () => string }): string | undefined {
  try {
    return req.resourceType?.();
  } catch {
    return undefined;
  }
}
