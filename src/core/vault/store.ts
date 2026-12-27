/**
 * The secrets a user has given PixelCheck the use of: for each its name, the
 * site it is bound to, and where its values are. The values are not here.
 *
 * Only `pixelcheck secret` changes the list, which asks at the terminal. No
 * MCP tool does: an AI that was talked into it could bind a password to
 * another site.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { z } from "zod";

import { withFileLockSync } from "../file-lock.js";
import { pixelcheckHome } from "../home-dir.js";
import { neverShow } from "../known-secrets.js";
import { VaultError } from "./errors.js";
import { systemKeychain, VALUE_MAX_BYTES, type SecretField } from "./keychain.js";
import { isItem, readFrom1Password } from "./onepassword.js";

const FIELD = z.enum(["username", "password"]);

const EntrySchema = z.object({
  name: z.string(),
  /** The origin its values may be typed into. */
  site: z.string(),
  /** The parts it has. */
  fields: z.array(FIELD).min(1),
  source: z.discriminatedUnion("kind", [
    /** The password store of the system; `keychain` is a macOS keychain other than the user's own. */
    z.object({ kind: z.literal("system"), keychain: z.string().refine((file) => path.isAbsolute(file)).optional() }),
    /** An item in 1Password, by its reference. PixelCheck only reads it. */
    z.object({ kind: z.literal("1password"), item: z.string().refine(isItem) }),
  ]),
});

export type SecretEntry = z.infer<typeof EntrySchema>;

const FileSchema = z.object({ version: z.literal(1), secrets: z.array(EntrySchema) });

/** A shorter password is in every text, so it could not be kept out of a reply. */
const PASSWORD_MIN_CHARS = 4;
/** A shorter user name, such as `admin`, is left in what PixelCheck says: it is a word of addresses and pages too. */
const USERNAME_HIDDEN_FROM = 8;

const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function checkSecretName(name: string): void {
  if (NAME.test(name)) return;
  throw new VaultError(`${JSON.stringify(name.slice(0, 60))} is not a usable name for a secret. Use up to 32 lowercase letters, digits, "-" and "_", starting with a letter or a digit.`);
}

export const listFile = (): string => path.join(pixelcheckHome(), "secrets.json");

/** The secrets there are, without their values. */
export function secretEntries(): SecretEntry[] {
  const file = listFile();
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new VaultError(`The list of secrets, ${file}, cannot be read: ${(err as Error).message}`, { cause: err });
  }
  try {
    return FileSchema.parse(JSON.parse(text)).secrets;
  } catch {
    throw new VaultError(`The list of secrets, ${file}, is damaged. Delete it, and add your secrets again with pixelcheck secret add. Their values are not in it.`);
  }
}

/** Change the list. Two commands at once do not lose an entry. */
export function changeEntries(change: (entries: SecretEntry[]) => SecretEntry[]): void {
  const file = listFile();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  withFileLockSync(`${file}.lock`, () => {
    const secrets = change(secretEntries());
    const draft = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(draft, `${JSON.stringify({ version: 1, secrets }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(draft, file);
  });
}

/** The secret `name`. Throws a {@link VaultError} that lists those there are. */
export function secretEntry(name: string): SecretEntry {
  const entries = secretEntries();
  const entry = entries.find((e) => e.name === name);
  if (entry) return entry;
  const there = entries.map((e) => `${e.name} (${e.site})`).join(", ");
  throw new VaultError(
    `There is no secret ${JSON.stringify(name.slice(0, 60))}. ${there === "" ? "Your user has added none" : `There are: ${there}`}. ` +
      `Only your user can add one, in a terminal: pixelcheck secret add <name> --site <address of the sign-in page>`,
  );
}

/** Why `value` cannot be used as the `field` of a secret. It is not in the text. */
export function whyUnusable(field: SecretField, value: string): string | undefined {
  if (value === "") return "it is empty";
  if (field === "password" && [...value].length < PASSWORD_MIN_CHARS) return `it is shorter than ${PASSWORD_MIN_CHARS} characters, so it could not be kept out of replies and logs`;
  if (Buffer.byteLength(value) > VALUE_MAX_BYTES) return `it is longer than ${VALUE_MAX_BYTES} bytes`;
  if (/[\p{Cc}\p{Cs}]/u.test(value)) return "it has a line break or another control character in it";
  return undefined;
}

/** From here on `value` is taken out of everything PixelCheck says or writes. */
export function hideValue(field: SecretField, value: string): void {
  if (field === "password" || [...value].length >= USERNAME_HIDDEN_FROM) neverShow(value);
}

/** What the store of `entry` has for one of its parts. */
async function read({ name, site, source }: SecretEntry, field: SecretField, limitMs: number): Promise<string> {
  if (source.kind === "1password") return readFrom1Password(source.item, field, limitMs);
  const keychain = systemKeychain({ file: source.keychain });
  const value = await keychain.get({ secret: name, site, field }, limitMs);
  if (value === undefined) throw new VaultError(`${keychain.name} has no ${field} of the secret ${name} for ${site}. Your user can add it again with pixelcheck secret add ${name} --replace.`);
  return value;
}

/** The value of a part of `entry`, asked for anew each time, and hidden from here on. */
export async function fetchValue(entry: SecretEntry, field: SecretField, limitMs: number): Promise<string> {
  if (!entry.fields.includes(field)) {
    throw new VaultError(`The secret ${entry.name} has no ${field}, only a ${entry.fields.join(" and a ")}. Your user can add it with pixelcheck secret add ${entry.name} --replace.`);
  }
  const value = await read(entry, field, limitMs);
  const why = whyUnusable(field, value);
  if (why !== undefined) throw new VaultError(`The ${field} of the secret ${entry.name} cannot be used: ${why}.`);
  hideValue(field, value);
  return value;
}
