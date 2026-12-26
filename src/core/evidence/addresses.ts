/**
 * How a page and a call to a server are named in a session's evidence: a page
 * by its address without credentials, a call by its path and the names of its
 * fields, and never by a value of either.
 */
import { isIP } from "node:net";

import { looksLikeSecretValue, redactUrl } from "../url-redaction.js";

/** The address a page is known by: credentials redacted, and without the place on the page it was opened at. */
export function pageAddress(url: string): string | undefined {
  if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) return undefined;
  const address = redactUrl(url);
  const hash = address.indexOf("#");
  // `#/orders` is a page of an app that keeps its route there.
  return hash === -1 || /^#!?\//.test(address.slice(hash)) ? address : address.slice(0, hash);
}

const ID = "{id}";

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Whether a part of a path is data and not the name of something: a number, an id, a token, an address. */
function isValue(segment: string): boolean {
  if (/^\d+$/.test(segment) || !/^[A-Za-z0-9._~$:-]+$/.test(segment) || looksLikeSecretValue(segment) || isIP(segment) !== 0) return true;
  const digits = segment.replace(/\D/g, "").length;
  // `v2`, `oauth2` and `s3` are names; `INV-2024-001` and a hash are not.
  return digits > 2 || (digits > 0 && segment.length > 20);
}

/** The place a call went to, with `{id}` for every part of its path that is a value. `typed` is what was typed, in lower case. */
export function callAddress(url: string, typed: ReadonlySet<string> = new Set()): string {
  const { origin, pathname } = new URL(url);
  const path = pathname
    .split("/")
    .map((raw) => {
      const segment = decoded(raw);
      return segment !== "" && (isValue(segment) || typed.has(segment.toLowerCase())) ? ID : raw;
    })
    .join("/");
  return origin + path;
}

/** Names of fields, and how many were left out because they look like data. */
export interface FieldNames {
  names: string[];
  left_out: number;
}

export const NO_NAMES: Readonly<FieldNames> = { names: [], left_out: 0 };

/** An object with more fields than this is a list by id, whose names are data. */
const MAX_FIELDS = 50;
/** The most names kept of one call. */
export const NAMES_KEPT = 60;
/** Fields of a field, and no deeper. */
const MAX_DEPTH = 2;
const ITEMS_READ = 20;

/** Whether a name of a field can be shown. A server can use anything as one: an e-mail address, an id, a key. */
export function isPlainName(name: string): boolean {
  return /^[A-Za-z_$@][\w$.:-]{0,59}$/.test(name) && !/\d{3}/.test(name) && name.replace(/\D/g, "").length <= 4 && !looksLikeSecretValue(name);
}

/** The names of the fields in `data`: `user.email`, `items[].id`. */
export function fieldNames(data: unknown): FieldNames {
  const names = new Set<string>();
  let leftOut = 0;
  const read = (value: unknown, prefix: string, depth: number): void => {
    if (Array.isArray(value)) {
      for (const item of value.slice(0, ITEMS_READ)) if (!Array.isArray(item)) read(item, `${prefix}[]`, depth);
      return;
    }
    if (value === null || typeof value !== "object") return;
    const fields = Object.entries(value);
    const under = prefix === "" ? "" : `${prefix}.`;
    if (fields.length > MAX_FIELDS) {
      names.add(`${under}*`);
      leftOut += fields.length;
      return;
    }
    for (const [name, inside] of fields) {
      if (!isPlainName(name)) {
        leftOut++;
        continue;
      }
      const before = names.size;
      if (depth < MAX_DEPTH) read(inside, `${under}${name}`, depth + 1);
      // A field with named fields is told by them, unless they are a list by id.
      if (names.size === before || names.has(`${under}${name}.*`)) names.add(`${under}${name}`);
    }
  };
  read(data, "", 1);
  return { names: [...names].sort().slice(0, NAMES_KEPT), left_out: leftOut + Math.max(0, names.size - NAMES_KEPT) };
}

function namesOf(given: Iterable<string>): FieldNames {
  const all = [...new Set(given)];
  const names = all.filter(isPlainName).sort().slice(0, NAMES_KEPT);
  return { names, left_out: all.length - names.length };
}

/** The names in an address's query. */
export function queryNames(url: string): FieldNames {
  return namesOf(new URL(url).searchParams.keys());
}

/** The names of the fields in a body that was sent, by its content type. */
export function fieldsOfBody(body: string, contentType: string): FieldNames {
  if (/\bjson\b/i.test(contentType)) {
    try {
      return fieldNames(JSON.parse(body));
    } catch {
      return NO_NAMES;
    }
  }
  if (/^application\/x-www-form-urlencoded/i.test(contentType)) return namesOf(new URLSearchParams(body).keys());
  if (/^multipart\/form-data/i.test(contentType)) {
    return namesOf([...body.matchAll(/^content-disposition: *form-data; *name="([^"\r\n]*)"/gim)].map((m) => m[1]!));
  }
  return NO_NAMES;
}
