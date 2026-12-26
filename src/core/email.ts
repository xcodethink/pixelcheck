/**
 * mail.tm temporary email client.
 *
 * Free, no-auth, JSON API. Used to verify welcome emails / OAuth
 * confirmations end-to-end.
 *
 * Docs: https://docs.mail.tm
 */

import { randomBytes } from "node:crypto";
import { callScopedFetch, callSignal, cancelOr, throwIfCallCancelled } from "./call-scope.js";

const BASE = process.env.MAIL_TM_BASE ?? "https://api.mail.tm";

/**
 * How long one request to the mail service may take. Without it a service
 * that does not answer held the step until Node's own limit (5 minutes).
 */
export const MAIL_REQUEST_TIMEOUT_MS = 15_000;

/** How often `waitForMessage` looks for a new message. */
const POLL_INTERVAL_MS = 3000;

export interface TempInbox {
  address: string;
  password: string;
  token: string;
  accountId: string;
}

export interface InboxMessage {
  id: string;
  from: { address: string; name?: string };
  subject: string;
  intro: string;
  text?: string;
  html?: string[];
  receivedAt: string;
}

interface JsonBody {
  [key: string]: unknown;
}

async function api<T>(
  method: string,
  path: string,
  body?: JsonBody,
  token?: string,
): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (token) headers["Authorization"] = `Bearer ${token}`;

  // Inside a tool call or an audit unit, a cancel or the unit's time limit
  // also aborts the request (call-scope.ts).
  try {
    const res = await callScopedFetch(`${BASE}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(MAIL_REQUEST_TIMEOUT_MS),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`mail.tm ${method} ${path} failed: ${res.status} ${text}`);
    }
    return (await res.json()) as T;
  } catch (err) {
    // A cancel is reported as the cancel, not as the request it aborted.
    const failure = cancelOr(err);
    if (failure === err && err instanceof Error && err.name === "TimeoutError") {
      throw new Error(
        `mail.tm ${method} ${path} did not answer within ${MAIL_REQUEST_TIMEOUT_MS / 1000} s`,
        { cause: err },
      );
    }
    throw failure;
  }
}

/** Wait `ms`, or less when the current call is cancelled meanwhile. */
function pause(ms: number): Promise<void> {
  const signal = callSignal();
  return new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Create a fresh temporary inbox.
 */
export async function createTempInbox(): Promise<TempInbox> {
  // mail.tm /domains returns either:
  //   - With Accept: application/ld+json → Hydra collection { "hydra:member": [...] }
  //   - With Accept: application/json     → plain array [...]
  // Handle both shapes defensively.
  const raw = await api<unknown>("GET", "/domains");
  const members: Array<{ domain: string }> = Array.isArray(raw)
    ? (raw as Array<{ domain: string }>)
    : (((raw as Record<string, unknown>)["hydra:member"] ??
        (raw as Record<string, unknown>)["member"]) as
        | Array<{ domain: string }>
        | undefined) ?? [];

  if (!Array.isArray(members) || members.length === 0) {
    throw new Error(
      `mail.tm: no domains in response: ${JSON.stringify(raw).slice(0, 200)}`,
    );
  }
  const domain = members[0]?.domain;
  if (!domain) {
    throw new Error("mail.tm: first domain entry has no .domain field");
  }

  const local = `audit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const address = `${local}@${domain}`;
  const password = `Aud!t_${randomBytes(12).toString("base64url")}`;

  // Create account
  const account = await api<{ id: string; address: string }>(
    "POST",
    "/accounts",
    { address, password },
  );

  // Get auth token
  const tokenRes = await api<{ token: string; id: string }>("POST", "/token", {
    address,
    password,
  });

  return {
    address,
    password,
    token: tokenRes.token,
    accountId: account.id,
  };
}

/**
 * List messages in an inbox (newest first).
 */
export async function listMessages(inbox: TempInbox): Promise<InboxMessage[]> {
  const raw = await api<unknown>("GET", "/messages", undefined, inbox.token);
  if (Array.isArray(raw)) return raw as InboxMessage[];
  const r = raw as Record<string, unknown>;
  const members =
    (r["hydra:member"] as InboxMessage[] | undefined) ??
    (r["member"] as InboxMessage[] | undefined) ??
    [];
  return Array.isArray(members) ? members : [];
}

/**
 * Fetch full content of a single message.
 */
export async function getMessage(
  inbox: TempInbox,
  messageId: string,
): Promise<InboxMessage> {
  return await api<InboxMessage>(
    "GET",
    `/messages/${messageId}`,
    undefined,
    inbox.token,
  );
}

/**
 * Wait for a message matching predicate, polling every 3 seconds up to timeoutMs.
 * A cancel (of the tool call, or the audit unit's time limit) ends the wait
 * with `CallCancelledError`.
 */
export async function waitForMessage(
  inbox: TempInbox,
  predicate: (m: InboxMessage) => boolean,
  timeoutMs: number,
): Promise<InboxMessage | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    throwIfCallCancelled();
    try {
      const messages = await listMessages(inbox);
      const match = messages.find(predicate);
      if (match) {
        // Fetch full content
        return await getMessage(inbox, match.id);
      }
    } catch {
      // Network glitch — keep polling, unless the call was cancelled.
      throwIfCallCancelled();
    }
    await pause(POLL_INTERVAL_MS);
  }
  throwIfCallCancelled();
  return null;
}
