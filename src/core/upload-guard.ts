/**
 * Which files an `upload` step may hand to a web page.
 *
 * What to upload is often decided by an AI that has just read a web page,
 * and a page can ask for any file by name. So only files of the project can
 * be chosen, whatever the name given leads to once links are followed, and
 * never the ones that usually hold passwords or keys. The rules are checked
 * before the page is touched: when one file is refused, none is sent.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { setByProjectEnv } from "./project-env.js";

export const MAX_UPLOAD_FILES = 10;
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

export class UploadRefusedError extends Error {
  /** `why`: the reason alone, for a file that was not to be uploaded. */
  constructor(message: string, readonly why?: string) {
    super(message);
    this.name = "UploadRefusedError";
  }
}

export interface UploadFile {
  /** Where the file really is, links followed. */
  path: string;
  name: string;
  bytes: number;
}

const SECRET_FOLDERS = new Set([".git", ".ssh", ".aws", ".gnupg"]);
const SECRET_FILES = [
  /^\.env/,
  /\.(pem|key|p12|pfx|kdbx|keychain|keychain-db)$/,
  /^\.(npmrc|netrc|pgpass|git-credentials)$/,
  /^_netrc$/,
  // SSH keys: any name `ssh-keygen` gives, and copies of them. Not id_card.png.
  /^id_(rsa|dsa|ecdsa|ed25519|xmss)/,
  /^id_[^.]*$/,
];

/** The part of `file` that says it may hold a password or a key; undefined when none does. */
function secretPart(file: string): string | undefined {
  const parts = file.split(/[\\/]/);
  const name = parts.pop()!;
  const folder = parts.find((part) => SECRET_FOLDERS.has(part.toLowerCase()));
  if (folder !== undefined) return `it is in a ${folder} folder`;
  return SECRET_FILES.some((pattern) => pattern.test(name.toLowerCase())) ? `${name} is a kind of file that usually holds passwords or keys` : undefined;
}

function isInside(folder: string, file: string): boolean {
  const from = path.relative(folder, file);
  return from !== "" && from !== ".." && !from.startsWith(`..${path.sep}`) && !path.isAbsolute(from);
}

function realOrGiven(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** The folder files can be uploaded from. A project's own `.env` cannot name another one. */
function uploadFolder(): string {
  const set = setByProjectEnv("PIXELCHECK_UPLOAD_DIR") ? undefined : process.env.PIXELCHECK_UPLOAD_DIR?.trim();
  const folder = realOrGiven(set || process.cwd());
  const home = realOrGiven(os.homedir());
  if (folder !== home && !isInside(folder, home) && folder !== path.parse(folder).root) return folder;
  throw new UploadRefusedError(
    set
      ? "PIXELCHECK_UPLOAD_DIR is the home folder or one above it. Set it to the folder the files to upload are in."
      : `PixelCheck was started in ${folder}, not in a project, so no file can be uploaded.\n` +
          "Set PIXELCHECK_UPLOAD_DIR in the environment PixelCheck runs in to the folder the files are in, and restart it.",
  );
}

/** Check the files of an `upload` step, given from the project folder or in full. Throws when any may not be uploaded. */
export function checkUploads(files: readonly string[]): UploadFile[] {
  if (files.length === 0) throw new UploadRefusedError("`files` is empty: name at least one file to upload.");
  if (files.length > MAX_UPLOAD_FILES) {
    throw new UploadRefusedError(`${files.length} files were given; one step uploads at most ${MAX_UPLOAD_FILES}.`);
  }
  const folder = uploadFolder();
  return files.map((given) => checkUpload(folder, given));
}

function checkUpload(folder: string, given: string): UploadFile {
  const refuse = (why: string): never => {
    throw new UploadRefusedError(`${JSON.stringify(given)} was not uploaded: ${why}.\nNo file was sent to the page.`, why);
  };
  const asked = path.resolve(folder, given);
  let real: string;
  try {
    real = fs.realpathSync(asked);
  } catch {
    // Not whether a file outside the folder exists.
    if (!isInside(folder, asked)) return refuse(`it is not in ${folder}, the only folder files are uploaded from`);
    return refuse(`there is no such file in ${folder}`);
  }
  if (!isInside(folder, real)) return refuse(`it is not in ${folder}, the only folder files are uploaded from`);
  const secret = secretPart(asked) ?? secretPart(real);
  if (secret) return refuse(secret);
  const stat = fs.statSync(real);
  if (!stat.isFile()) return refuse(stat.isDirectory() ? "it is a folder. Name the files in it" : "it is not a regular file");
  if (stat.size > MAX_UPLOAD_BYTES) {
    return refuse(`it is ${Math.ceil(stat.size / 1024 / 1024)} MB, and the most is ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
  }
  return { path: real, name: path.basename(real), bytes: stat.size };
}
