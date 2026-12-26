/**
 * What the browser says while one call in a session runs, for the session's
 * evidence: the documents its tabs asked for, the calls its pages made, and
 * the links of the page the call ended on.
 *
 * It listens from the call's start to its end and not in between, so that
 * nothing a person does in the browser is heard. Of what was sent and
 * answered only the names of the fields leave this file.
 */
import type { BrowserContext, Page, Request, Response } from "playwright";

import { settlesWithin } from "../call-scope.js";
import { clipText } from "../error-text.js";
import { getLogger } from "../logger.js";
import { isMocked } from "../mocks.js";
import { withinReadLimit } from "../page-read-limit.js";
import { removableListeners } from "../removable-listeners.js";
import { fieldNames, fieldsOfBody, type FieldNames } from "./addresses.js";
import { LIMITS, LINK_TEXT_MAX, type Observed, type OpenedDocument, type PageLink, type SeenRequest } from "./record.js";

const log = getLogger("evidence");

/** The calls of one call that are looked at. */
const REQUESTS_MAX = 500;
/** How long the end of a call waits for answers whose names are still being read, and for the links. */
const READ_LIMIT_MS = 500;
const LINKS_LIMIT_MS = 1_000;
/** A longer answer is not read for its names. */
const ANSWER_MAX_BYTES = 1_000_000;
const ADDRESS_MAX = 4_000;

export interface CallWatch {
  /** Stop, and give what was seen. `page` is the one the call ended on, for its links. */
  end(page: Page | undefined): Promise<Observed>;
  /** Stop, when the call failed. Does nothing after {@link end}. */
  stop(): void;
}

interface Heard {
  request: Request;
  status: number | null;
  returns?: FieldNames;
}

/** The request for the page of a tab, not for a frame in it. */
function isTabDocument(request: Request): boolean {
  try {
    return request.isNavigationRequest() && request.frame().parentFrame() === null;
  } catch {
    // A service worker's request has no frame.
    return false;
  }
}

/** A request a page makes to a server for data, or a form it sends. */
function isCall(request: Request): boolean {
  if (!/^https?:/i.test(request.url())) return false;
  const kind = request.resourceType();
  return kind === "xhr" || kind === "fetch" || kind === "eventsource" || (request.isNavigationRequest() && request.method() !== "GET");
}

async function namesInAnswer(response: Response): Promise<FieldNames | undefined> {
  if (!/\bjson\b/i.test(response.headers()["content-type"] ?? "")) return undefined;
  const body = await response.body();
  return body.length > ANSWER_MAX_BYTES ? undefined : fieldNames(JSON.parse(body.toString("utf8")));
}

/** Runs in the page, and so defines no function by a name: see block-page.ts. */
function readLinks(max: number): { links: Array<{ url: string; text: string }>; signInForm: boolean } {
  const links: Array<{ url: string; text: string }> = [];
  let signInForm = false;
  const roots: Array<Document | ShadowRoot> = [document];
  for (let root = roots.pop(); root; root = roots.pop()) {
    for (const el of Array.from(root.querySelectorAll("*"))) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
      if (el instanceof HTMLInputElement) signInForm ||= el.type === "password" && el.getClientRects().length > 0;
      else if ((el instanceof HTMLAnchorElement || el instanceof HTMLAreaElement) && el.href && links.length < max) {
        links.push({ url: String(el.href), text: String(el.getAttribute("aria-label") || el.textContent || "").slice(0, 500).replace(/\s+/g, " ").trim() });
      }
    }
  }
  return { links, signInForm };
}

/** What the page gave as its links. It runs the code that reads them, and can answer anything. */
function linksIn(given: unknown): PageLink[] {
  if (!Array.isArray(given)) return [];
  return given.slice(0, LIMITS.links).flatMap((link: Partial<Record<keyof PageLink, unknown>> | null) =>
    typeof link?.url === "string" && typeof link.text === "string" && link.url.length <= ADDRESS_MAX ? [{ url: link.url, text: clipText(link.text, LINK_TEXT_MAX) }] : [],
  );
}

/** Listen to `context` for one call. `knows` says of which answers the names are known already. */
export function watchCall(context: BrowserContext, knows: (request: Pick<SeenRequest, "method" | "url" | "status">) => boolean): CallWatch {
  const listeners = removableListeners(context);
  const documents = new Map<Request, OpenedDocument>();
  const calls = new Map<Request, Heard>();
  const reading: Array<Promise<unknown>> = [];

  listeners.on("request", (request) => {
    if (isTabDocument(request)) {
      const before = request.redirectedFrom();
      const last = before && documents.get(before);
      if (last) last.to = request.url();
      documents.set(request, { url: request.url(), status: null, ...(request.method() !== "GET" ? { sent: true as const } : {}) });
    }
    if (calls.size < REQUESTS_MAX && isCall(request)) calls.set(request, { request, status: null });
  });
  listeners.on("response", (response) => {
    // One that was asked for before the call is not the call's.
    const request = response.request();
    const status = response.status();
    const document = documents.get(request);
    if (document) document.status = status;
    const heard = calls.get(request);
    if (!heard) return;
    heard.status = status;
    if (knows({ method: request.method(), url: request.url(), status })) return;
    reading.push(namesInAnswer(response).then((names) => void (heard.returns = names), () => undefined));
  });
  listeners.on("requestfailed", (request) => {
    // Given up for another address, or a download: no answer to tell of.
    if (/ERR_ABORTED|NS_BINDING_ABORTED/.test(request.failure()?.errorText ?? "") && documents.get(request)?.status === null) documents.delete(request);
  });

  const seenRequest = ({ request, status, returns }: Heard): SeenRequest => {
    const body = request.postData();
    return {
      method: request.method(),
      url: request.url(),
      status,
      ...(body ? { sends: fieldsOfBody(body, request.headers()["content-type"] ?? "") } : {}),
      ...(returns ? { returns } : {}),
      ...(isMocked(request) ? { mocked: true } : {}),
    };
  };

  return {
    stop: () => listeners.removeAll(),
    end: async (page) => {
      listeners.removeAll();
      const [, read] = await Promise.all([
        settlesWithin(Promise.all(reading), READ_LIMIT_MS),
        page && withinReadLimit(page.evaluate(readLinks, LIMITS.links), "reading its links", LINKS_LIMIT_MS).catch((err: unknown) => {
          log.debug({ err: err instanceof Error ? err.message : String(err) }, "could not read the links of a page");
          return undefined;
        }),
      ]);
      return {
        documents: [...documents.values()],
        links: linksIn(read?.links),
        requests: [...calls.values()].map(seenRequest),
        signInForm: read?.signInForm === true,
      };
    },
  };
}
