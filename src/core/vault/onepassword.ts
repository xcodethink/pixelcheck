/**
 * Values that stay in 1Password. PixelCheck keeps the reference to an item
 * and asks `op`, 1Password's command-line program, each time. How often the
 * user has to approve that is a setting of 1Password.
 */
import { VaultError } from "./errors.js";
import type { SecretField } from "./keychain.js";
import { complaintOf, findProgram, runProgram } from "./program.js";

/** `op://vault/item`. A name can have spaces in it. */
const ITEM = /^op:\/\/[^/?#\p{Cc}]+\/[^/?#\p{Cc}]+$/u;
/** What `op` puts before each of its errors: `[ERROR] 2026/01/31 09:30:00 `. */
const ERROR_HEAD = /^\[ERROR\] [\d/]+ [\d:]+ /;

/** Whether `text` is the reference to an item, and so nothing `op` could take for an option. */
export const isItem = (text: string): boolean => ITEM.test(text);

/** The reference to an item as a user writes it, checked. */
export function checkItem(reference: string): string {
  const item = reference.trim().replace(/\/$/, "");
  if (isItem(item)) return item;
  throw new VaultError(
    `${JSON.stringify(reference.slice(0, 200))} is not a reference to a 1Password item. Write op://<vault>/<item>, such as op://Private/Shop. PixelCheck reads its fields username and password.`,
  );
}

/** The value of a field of an item. */
export async function readFrom1Password(item: string, field: SecretField, limitMs: number): Promise<string> {
  const program = findProgram("op");
  if (program === undefined) throw new VaultError("The 1Password program op is not on the PATH. Install it, and turn on its integration with the 1Password app.");
  const ran = await runProgram("1Password", program, ["read", "--no-newline", `${item}/${field}`], { limitMs });
  if (ran.code === 0 && ran.stdout !== "") return ran.stdout;
  throw new VaultError(`1Password did not give the ${field} of ${item}: ${ran.code === 0 ? "the field is empty" : complaintOf(ran).replace(ERROR_HEAD, "")}.`);
}
