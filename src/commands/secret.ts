/**
 * `pixelcheck secret`: give PixelCheck the use of a password that stays in
 * the password store of the system.
 *
 * The password is asked for at the terminal and nowhere else. There is no
 * option for it and it is not read from a pipe: a command line is in the
 * shell's history and in the list of processes, and an AI that writes the
 * command would have the password.
 *
 * Exit codes: 0 done, 2 not done, 130 stopped with Ctrl+C.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { VaultError } from "../core/vault/errors.js";
import { systemKeychain, type Keychain, type SecretField } from "../core/vault/keychain.js";
import { siteOrigin } from "../core/vault/origin-check.js";
import { changeEntries, checkSecretName, hideValue, secretEntries, whyUnusable, type SecretEntry } from "../core/vault/store.js";
import { openPrompt, PromptEndedError, type Prompt } from "./hidden-prompt.js";

export interface SecretAddOptions {
  site: string;
  /** macOS only: a keychain file other than the user's own. */
  keychain?: string;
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

const storeOf = ({ source }: SecretEntry): Keychain => systemKeychain({ file: source.keychain });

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
  const samePlace = now !== undefined && now.site === old.site && now.source.keychain === old.source.keychain;
  for (const field of old.fields) {
    if (!samePlace || !now.fields.includes(field)) await storeOf(old).remove({ secret: old.name, site: old.site, field }, STORE_LIMIT_MS);
  }
}

function keychainFile(option: string | undefined): string | undefined {
  if (option === undefined) return undefined;
  const file = path.resolve(option);
  // Asked for a file that is not there, macOS opens a window.
  if (!fs.existsSync(file)) throw new VaultError(`There is no keychain at ${file}.`);
  return file;
}

async function add(name: string, opts: SecretAddOptions, io: SecretCommandIo): Promise<void> {
  checkSecretName(name);
  const site = siteOrigin(opts.site);
  const old = secretEntries().find((e) => e.name === name);
  if (old && !opts.replace) throw new VaultError(`There is a secret ${name} already, for ${old.site}. Use --replace to put another one in its place.`);
  const source: SecretEntry["source"] = { kind: "system", keychain: keychainFile(opts.keychain) };
  const keychain = systemKeychain({ file: source.keychain });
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
  const entry: SecretEntry = { name, site, fields: FIELDS.filter((f) => values[f] !== undefined), source };
  for (const field of entry.fields) hideValue(field, values[field]!);
  await store(keychain, entry, values, !old);
  changeEntries((entries) => [...entries.filter((e) => e.name !== name), entry]);
  io.out("Saved. PixelCheck itself keeps only the name and the site.");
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
  for (const entry of entries) io.out(`${entry.name}  ${entry.site}  ${entry.fields.map((f) => LABELS[f]).join(" and ")}, in ${storeOf(entry).name}`);
}

async function remove(name: string, io: SecretCommandIo): Promise<void> {
  const entry = secretEntries().find((e) => e.name === name);
  if (!entry) throw new VaultError(`There is no secret ${JSON.stringify(name.slice(0, 60))}. See them with: pixelcheck secret list`);
  await removeValues(entry);
  changeEntries((entries) => entries.filter((e) => e.name !== name));
  io.out(`Removed ${name}, from ${storeOf(entry).name} too.`);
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
