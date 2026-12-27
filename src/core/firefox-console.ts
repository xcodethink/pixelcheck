/**
 * What differs in Firefox between a page's problems and what is said of them.
 *
 * Firefox has no console message for a request that answered an error
 * status, so {@link statusMessage} writes the one Chromium has. Its own
 * messages arrive as `[JavaScript Error: "…" {file: "…" line: 1}]`, and one
 * failed request is often followed by one or two of them. An object that a
 * page logs, an Error too, arrives as no more than its kind.
 *
 * For what Chromium does, see console-errors.ts.
 */
import type { ConsoleMessage, JSHandle, Response } from "playwright";
import { withoutFragment } from "./without-fragment.js";

/** The words Chromium has for a request that answered an error status. */
export function statusMessage(response: Response): string {
  return `Failed to load resource: the server responded with a status of ${response.status()} (${response.statusText()})`;
}

/** One of the browser's own messages, out of its wrapping. */
export interface OwnMessage {
  text: string;
  /** The file it is about, if it names one. */
  file?: string;
}

const WRAPPED = /^\[JavaScript Error: "([\s\S]*?)"(?: \{file: "([^"]*)"(?: line: \d+)?\})?\]$/;

/** The message `text` holds when it is one of Firefox's own, not the page's. */
export function ownMessage(text: string): OwnMessage | undefined {
  const m = WRAPPED.exec(text);
  return m ? { text: m[1]!, ...(m[2] ? { file: m[2] } : {}) } : undefined;
}

/** Firefox asks for a site's icon by itself; what comes of that is no problem of the page. */
export function isAboutIcon(message: OwnMessage): boolean {
  return message.file?.endsWith("/FaviconLoader.sys.mjs") ?? false;
}

/** The address a message is about. */
const ADDRESS = /\b(?:https?|wss?):\/\/[^\s"“”]+/;
/** A failure these words explain better than the code of the failed request does. */
const EXPLAINS = /^Cross-Origin Request Blocked: .*\(Reason: (?!CORS request did not succeed\))/;

/** The form of an address in which the reports of one failure agree: a message can have a full stop after it. */
function keyOf(url: string): string {
  return withoutFragment(url).slice(0, 4_000).replace(/\.+$/, "");
}

interface Address {
  /** How many of its failures were reported. */
  failures: number;
  /** How often each message about it has come. */
  messages: Map<string, number>;
  /** Puts a better text in place of the last failure's. */
  correct?: (text: string) => void;
}

const ADDRESSES_KEPT = 200;
const MESSAGES_KEPT = 20;

/**
 * Tells a message about a failure that was reported from one that is itself
 * the only report of its failure. Each message comes once for a failure, so
 * a message that has come more often than the address failed is about another
 * failure. Bounded, like all that a page can make grow.
 */
export class ReportedFailures {
  private readonly addresses = new Map<string, Address>();

  /** A failure of `url` was reported; `correct` replaces the text it was reported with. */
  add(url: string, correct?: (text: string) => void): void {
    const address = this.of(url);
    address.failures++;
    address.correct = correct;
  }

  /** Whether `text`, a message of Firefox, is about a failure that was reported already. When it is not, it reports one. */
  covers(text: string): boolean {
    const url = ADDRESS.exec(text)?.[0];
    if (url === undefined) return false;
    const address = this.of(url);
    const times = (address.messages.get(text) ?? 0) + 1;
    if (address.messages.size < MESSAGES_KEPT || times > 1) address.messages.set(text, times);
    if (times > address.failures) {
      address.failures++;
      address.correct = undefined;
      return false;
    }
    if (EXPLAINS.test(text)) {
      address.correct?.(text);
      address.correct = undefined;
    }
    return true;
  }

  private of(url: string): Address {
    const key = keyOf(url);
    const address = this.addresses.get(key) ?? { failures: 0, messages: new Map<string, number>() };
    // Re-inserted, so the address unused the longest is the first one in the map.
    this.addresses.delete(key);
    this.addresses.set(key, address);
    if (this.addresses.size > ADDRESSES_KEPT) this.addresses.delete(this.addresses.keys().next().value!);
    return address;
  }
}

/** Where a logged object stands in the text of its message. */
const OBJECT = /(?:^|\s)(?:JSHandle@\w+|Array|Object|Error)(?=\s|$)/;

/** The arguments of `message` when its text has only the kind of one of them. */
export function unreadArguments(message: ConsoleMessage): JSHandle[] | undefined {
  if (!OBJECT.test(message.text())) return undefined;
  const args = message.args();
  return args.length > 0 ? args : undefined;
}

/** How much of what was logged is read. */
const READ_MAX_CHARS = 4_000;

/** What `args` say, put together as a console does. Rejects when the page has gone. */
export async function readArguments([first, ...rest]: JSHandle[]): Promise<string> {
  return first!.evaluate(
    (head: unknown, { tail, max }: { tail: unknown[]; max: number }): string => {
      const shown = (value: unknown): string => {
        if (value instanceof Error) return value.stack ? `${String(value)}\n${value.stack}` : String(value);
        if (typeof value !== "object" || value === null) return String(value);
        try {
          return JSON.stringify(value) ?? String(value);
        } catch {
          return String(value);
        }
      };
      const values = [...tail];
      const start =
        typeof head === "string"
          ? head.replace(/%[sdifoOc%]/g, (mark) => {
              if (mark === "%%") return "%";
              if (values.length === 0) return mark;
              const value = values.shift();
              return mark === "%c" ? "" : shown(value);
            })
          : shown(head);
      return [start, ...values.map(shown)].join(" ").slice(0, max);
    },
    { tail: rest, max: READ_MAX_CHARS },
  );
}
