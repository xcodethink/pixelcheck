/**
 * `pixelcheck secret`: give PixelCheck the use of a password that stays in
 * the password store of the system, or in 1Password.
 *
 * The password is asked for at the terminal and nowhere else. There is no
 * option for it and it is not read from a pipe: a command line is in the
 * shell's history and in the list of processes, and an AI that writes the
 * command would have the password. A login in 1Password is there already, so
 * the question is whether the site may have it: asked at the terminal as
 * well, since that is not for an AI to say.
 *
 * Exit codes: 0 done, 2 not done, 130 stopped with Ctrl+C.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { VaultError } from "../core/vault/errors.js";
import { systemKeychain, type Keychain, type SecretField } from "../core/vault/keychain.js";
import { checkItem } from "../core/vault/onepassword.js";
import { siteOrigin } from "../core/vault/origin-check.js";
import { changeEntries, checkSecretName, fetchValue, hideValue, secretEntries, whyUnusable, type SecretEntry } from "../core/vault/store.js";
import { openPrompt, PromptEndedError, type Prompt } from "./hidden-prompt.js";

export interface SecretAddOptions {
  site: string;
  /** macOS only: a keychain file other than the user's own. */
  keychain?: string;
  /** The reference to an item in 1Password, to use in place of a password that is asked for. */
  op?: string;
  replace?: boolean;
}

export interface SecretCommandIo {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Undefined when there is no terminal to ask at. */
  prompt: (() => Prompt) | undefined;
}

/** The terminal of this process, when it has one for both directions. */
export const terminalPrompt = (): SecretCommandIo["prompt"] => (process.stdin.isTTY && process.stdout.isTTY ? () => openPrompt() : undefined);

/** The user may have to unlock the store first. */
const STORE_LIMIT_MS = 120_000;
/** How often an answer can be given again. */
const TRIES = 3;
const FIELDS: readonly SecretField[] = ["username", "password"];

const LABELS: Record<SecretField, string> = { username: "user name", password: "password" };

/** The store PixelCheck put the values into. Undefined for an item in 1Password, which is the user's own. */
const storeOf = ({ source }: SecretEntry): Keychain | undefined => (source.kind === "system" ? systemKeychain({ file: source.keychain }) : undefined);

/** Where the values are, for a person. */
const placeOf = (entry: SecretEntry): string => (entry.source.kind === "1password" ? `1Password (${entry.source.item})` : storeOf(entry)!.name);

async function ask(prompt: Prompt, io: SecretCommandIo): Promise<Partial<Record<SecretField, string>>> {
  const usable = (field: SecretField, value: string): boolean => {
    const why = whyUnusable(field, value);
    if (why !== undefined) io.err(`It cannot be used: ${why}.`);
    return why === undefined;
  };
  for (let i = 0; i < TRIES; i++) {
    const username = (await prompt.ask("User name (Enter for none): ")).trim();
    if (username !== "" && !usable("username", username)) continue;
    for (let j = 0; j < TRIES; j++) {
      const password = await prompt.askHidden("Password (not shown): ");
      if (!usable("password", password)) continue;
      if ((await prompt.askHidden("Password again: ")) !== password) {
        io.err("The two are not the same.");
        continue;
      }
      return { ...(username !== "" && { username }), password };
    }
    break;
  }
  throw new VaultError("Nothing was saved.");
}

/** Store each value and read it back. Leaves no part of a new secret behind when that fails. */
async function store(keychain: Keychain, entry: SecretEntry, values: Partial<Record<SecretField, string>>, isNew: boolean): Promise<void> {
  try {
    for (const field of entry.fields) {
      const item = { secret: entry.name, site: entry.site, field };
      await keychain.set(item, values[field]!, STORE_LIMIT_MS);
      if ((await keychain.get(item, STORE_LIMIT_MS)) !== values[field]) throw new VaultError(`${keychain.name} did not give back the ${LABELS[field]} it was given.`);
    }
  } catch (err) {
    if (isNew) for (const field of entry.fields) await keychain.remove({ secret: entry.name, site: entry.site, field }, STORE_LIMIT_MS).catch(() => undefined);
    throw err;
  }
}

/** Delete the values of `old` that `now` has not taken the place of. */
async function removeValues(old: SecretEntry, now?: SecretEntry): Promise<void> {
  const store = storeOf(old);
  if (!store) return;
  const samePlace = now !== undefined && now.site === old.site && JSON.stringify(now.source) === JSON.stringify(old.source);
  for (const field of old.fields) {
    if (!samePlace || !now.fields.includes(field)) await store.remove({ secret: old.name, site: old.site, field }, STORE_LIMIT_MS);
  }
}

function keychainFile(option: string | undefined): string | undefined {
  if (option === undefined) return undefined;
  const file = path.resolve(option);
  // Asked for a file that is not there, macOS opens a window.
  if (!fs.existsSync(file)) throw new VaultError(`There is no keychain at ${file}.`);
  return file;
}

/** Ask for the values and put them into the store of the system. */
async function addToStore(name: string, site: string, file: string | undefined, isNew: boolean, io: SecretCommandIo): Promise<SecretEntry> {
  const keychain = systemKeychain({ file });
  if (!io.prompt) {
    throw new VaultError("pixelcheck secret add asks for the password, so it needs a terminal. It takes no password as an option or from a pipe. Run it in a terminal yourself.");
  }
  // A store that cannot be used is found out before anything is typed.
  await keychain.get({ secret: name, site, field: "password" }, STORE_LIMIT_MS);

  io.out(`${name} will be typed only into pages of ${site}. The password goes into ${keychain.name}.`);
  const prompt = io.prompt();
  let values: Partial<Record<SecretField, string>>;
  try {
    values = await ask(prompt, io);
  } finally {
    prompt.close();
  }
  const entry: SecretEntry = { name, site, fields: FIELDS.filter((f) => values[f] !== undefined), source: { kind: "system", ...(file !== undefined && { keychain: file }) } };
  for (const field of entry.fields) hideValue(field, values[field]!);
  await store(keychain, entry, values, isNew);
  return entry;
}

/** Ask whether `site` may have a login that is in 1Password, and see that it can be read. */
async function useItem(name: string, site: string, item: string, io: SecretCommandIo): Promise<SecretEntry> {
  if (!io.prompt) throw new VaultError("pixelcheck secret add asks whether the site may have the login, so it needs a terminal. Run it in a terminal yourself.");
  const prompt = io.prompt();
  try {
    const answer = await prompt.ask(`PixelCheck will read ${item} from 1Password each time it is needed, and type it only into pages of ${site}. Go on? (yes/no) `);
    if (!/^y(es)?$/i.test(answer.trim())) throw new VaultError("Nothing was saved.");
  } finally {
    prompt.close();
  }
  const entry: SecretEntry = { name, site, fields: [...FIELDS], source: { kind: "1password", item } };
  await fetchValue(entry, "password", STORE_LIMIT_MS);
  try {
    await fetchValue(entry, "username", STORE_LIMIT_MS);
    return entry;
  } catch (err) {
    if (!(err instanceof VaultError)) throw err;
    io.err(`Only the password can be filled in. ${err.message}`);
    return { ...entry, fields: ["password"] };
  }
}

async function add(name: string, opts: SecretAddOptions, io: SecretCommandIo): Promise<void> {
  checkSecretName(name);
  const site = siteOrigin(opts.site);
  if (opts.op !== undefined && opts.keychain !== undefined) throw new VaultError("Use --op or --keychain, not both.");
  const item = opts.op === undefined ? undefined : checkItem(opts.op);
  const old = secretEntries().find((e) => e.name === name);
  if (old && !opts.replace) throw new VaultError(`There is a secret ${name} already, for ${old.site}. Use --replace to put another one in its place.`);
  const entry = item === undefined ? await addToStore(name, site, keychainFile(opts.keychain), !old, io) : await useItem(name, site, item, io);
  changeEntries((entries) => [...entries.filter((e) => e.name !== name), entry]);
  io.out(`Saved. PixelCheck itself keeps only the name${item === undefined ? " and the site" : ", the site and the reference to the item"}.`);
  io.out(`An AI fills it in with an act step, in a session with a profile, and is not shown it: {"type": "fill_secret", "selector": "...", "secret": "${name}"}`);
  if (old) {
    await removeValues(old, entry).catch((err: unknown) => {
      if (!(err instanceof VaultError)) throw err;
      io.err(`What was there before, for ${old.site}, could not be deleted: ${err.message}`);
    });
  }
}

function list(io: SecretCommandIo): void {
  const entries = secretEntries();
  if (entries.length === 0) io.out("There are no secrets. Add one with: pixelcheck secret add <name> --site <address of the sign-in page>");
  for (const entry of entries) io.out(`${entry.name}  ${entry.site}  ${entry.fields.map((f) => LABELS[f]).join(" and ")}, in ${placeOf(entry)}`);
}

async function remove(name: string, io: SecretCommandIo): Promise<void> {
  const entry = secretEntries().find((e) => e.name === name);
  if (!entry) throw new VaultError(`There is no secret ${JSON.stringify(name.slice(0, 60))}. See them with: pixelcheck secret list`);
  await removeValues(entry);
  changeEntries((entries) => entries.filter((e) => e.name !== name));
  io.out(entry.source.kind === "1password" ? `Removed ${name}. ${entry.source.item} is still in 1Password.` : `Removed ${name}, from ${placeOf(entry)} too.`);
}

async function exitCodeOf(io: SecretCommandIo, run: () => Promise<void> | void): Promise<number> {
  try {
    await run();
    return 0;
  } catch (err) {
    if (err instanceof PromptEndedError) {
      io.err("Stopped. Nothing was saved.");
      return 130;
    }
    if (!(err instanceof VaultError)) throw err;
    io.err(err.message.charAt(0).toUpperCase() + err.message.slice(1));
    return 2;
  }
}

/** Run the command and return its exit code. */
export const secretAddCommand = (name: string, opts: SecretAddOptions, io: SecretCommandIo): Promise<number> => exitCodeOf(io, () => add(name, opts, io));
export const secretListCommand = (io: SecretCommandIo): Promise<number> => exitCodeOf(io, () => list(io));
export const secretRemoveCommand = (name: string, io: SecretCommandIo): Promise<number> => exitCodeOf(io, () => remove(name, io));
