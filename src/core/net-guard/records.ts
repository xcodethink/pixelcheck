/**
 * The network guard's records of refused and failed requests, kept within
 * limits as they arrive.
 *
 * A page can send request after request to an address the guard refuses,
 * each with a path of its own choosing, about 16 KB at most over plain
 * http. Kept in full, 100,000 such requests held about 1.5 GB for the
 * rest of the call, with no limit. So:
 *
 *   - a record's target is cut to {@link GUARD_TARGET_MAX_CHARS}
 *     characters, marked with "…" ({@link clipTarget}; the proxy cuts it
 *     when it makes the record);
 *   - a list keeps its first {@link GUARD_RECORDS_KEPT} records, in order,
 *     and only counts the rest; the reply's notices say how many were left
 *     out ({@link guardRecordsLeftOut});
 *   - a list made findable also remembers the last record for each of its
 *     {@link GUARD_TARGETS_FINDABLE} most recent targets, with its number,
 *     so a navigation the guard refused after the first records filled the
 *     list still finds its record ({@link guardRecordSince}). The browser
 *     reports a navigation within moments of the refusal; it would miss
 *     its record only if that many other targets were refused in between.
 *
 * The lists stay plain arrays, so the types that hold them do not change;
 * what a list counts beyond its entries is looked up by the array, as
 * `consoleErrorCount` does for console errors.
 */

/** How many records a list keeps. */
export const GUARD_RECORDS_KEPT = 50;

/** How long a record's target may be. */
export const GUARD_TARGET_MAX_CHARS = 512;

/** How many recent targets a findable list remembers. */
const GUARD_TARGETS_FINDABLE = 1000;

/** A record's target, cut to {@link GUARD_TARGET_MAX_CHARS} characters and marked with "…". */
export function clipTarget(target: string): string {
  if (target.length <= GUARD_TARGET_MAX_CHARS) return target;
  // Do not leave half of a surrogate pair at the cut.
  const code = target.charCodeAt(GUARD_TARGET_MAX_CHARS - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? GUARD_TARGET_MAX_CHARS - 1 : GUARD_TARGET_MAX_CHARS;
  // A copy, not a slice: a slice can keep the whole string it was cut from in memory.
  return `${Buffer.from(target.slice(0, end), "utf16le").toString("utf16le")}…`;
}

interface Log<T> {
  /** How many records have been added, kept or not: the next one's number. */
  added: number;
  /** How many were added after the list was full. */
  leftOut: number;
  /** The last record for each recent target, least recent first; null for a list that is not findable. */
  recent: Map<string, { seq: number; entry: T }> | null;
}

const logs = new WeakMap<readonly object[], Log<object>>();

/**
 * An empty list that {@link addGuardRecord} fills within the limits above.
 * `findable` lists also answer {@link guardRecordSince} for records past
 * the kept ones.
 */
export function newGuardRecords<T extends { target: string }>(findable = false): T[] {
  const list: T[] = [];
  logs.set(list, { added: 0, leftOut: 0, recent: findable ? new Map() : null });
  return list;
}

/** Add a record to `list`: kept while the list has room, counted either way. A list no log fills takes every record. */
export function addGuardRecord<T extends { target: string }>(list: T[], entry: T): void {
  const log = logs.get(list) as Log<T> | undefined;
  if (!log) {
    list.push(entry);
    return;
  }
  const seq = log.added++;
  if (list.length < GUARD_RECORDS_KEPT) list.push(entry);
  else log.leftOut++;
  const recent = log.recent;
  if (!recent) return;
  recent.delete(entry.target);
  recent.set(entry.target, { seq, entry });
  if (recent.size > GUARD_TARGETS_FINDABLE) recent.delete(recent.keys().next().value!);
}

/** How many records `list` counted but did not keep: 0 for a list no log fills. */
export function guardRecordsLeftOut(list: readonly object[]): number {
  return logs.get(list)?.leftOut ?? 0;
}

/** Where `list` stood at a moment: its length, and the number its next record will get. */
export interface GuardRecordMark {
  index: number;
  seq: number;
}

export function guardRecordMark(list: readonly object[]): GuardRecordMark {
  return { index: list.length, seq: logs.get(list)?.added ?? 0 };
}

/**
 * The first record for `target` that `list` received after `mark`: among
 * the kept records, and otherwise, for a findable list, the last one it
 * remembers for that target, when it came after `mark`. `target` is
 * matched as written or as {@link clipTarget} cuts it.
 */
export function guardRecordSince<T extends { target: string }>(
  list: readonly T[],
  mark: GuardRecordMark,
  target: string,
): T | undefined {
  const clipped = clipTarget(target);
  const kept = list.slice(mark.index).find((e) => e.target === target || e.target === clipped);
  if (kept) return kept;
  const hit = (logs.get(list) as Log<T> | undefined)?.recent?.get(clipped);
  return hit && hit.seq >= mark.seq ? hit.entry : undefined;
}
