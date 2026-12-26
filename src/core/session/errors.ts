/**
 * What can go wrong with a browser session, and what a reply says when a
 * session is not the way the last call left it.
 */

/** The codes a caller can act on. */
export type SessionErrorCode =
  /** Another call has been using the session for longer than this one waited. */
  | "session_busy"
  /** No session can be added; the message lists the ones there are. */
  | "session_limit"
  /** The session's browser or page is gone; the next call with a URL opens a new one. */
  | "session_lost"
  /** Another session is using the same saved profile. */
  | "profile_busy"
  /** A person has the session's browser. */
  | "handed_over";

export class SessionError extends Error {
  constructor(
    readonly code: SessionErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SessionError";
  }
}

/** The call's own arguments do not fit the session: a bad name, a changed setting, no page to look at yet. */
export class SessionArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionArgumentError";
  }
}

/** Something the caller has to know about the session, for the reply of the call it is given to. */
export interface SessionNotice {
  code:
    | "session_lost"
    | "session_idle_closed"
    | "session_evicted"
    | "call_cancelled"
    | "tab_replaced"
    | "tab_closed"
    | "tab_limit"
    | "handoff_over"
    | "site_refused"
    | "login_not_saved_yet"
    | "login_saved"
    | "login_not_saved"
    | "login_not_kept";
  text: string;
}

/** A duration for a message: seconds up to two minutes, then minutes. */
export function howLong(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 120) return `${s} s`;
  return `${Math.round(s / 60)} min`;
}
