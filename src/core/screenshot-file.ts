/**
 * Read a screenshot from a path the caller gave.
 *
 * `judge`, `compare` and `calibrate_critic` take the path of an existing
 * screenshot and send its bytes to the vision model. The path comes from
 * the caller, so it can name any file on the machine: a private file would
 * go to the model, and a named pipe or a device such as `/dev/zero` would
 * keep a plain read waiting forever. This reader takes a file only when,
 * with links followed, it is a regular file no larger than
 * {@link MAX_SCREENSHOT_BYTES} that starts like a PNG, JPEG or WebP image.
 * It looks at the file's type before opening it and opens it without
 * waiting, so no path can hold the call up.
 *
 * Every refused path gets the same sentence, whether the file is missing,
 * private or something else than an image: which of them it was would tell
 * the caller what is on the machine. The reason is the error's `cause`.
 */

import * as fs from "node:fs";

/**
 * The largest screenshot read, in bytes (64 MiB). A full-page capture of a
 * long page is a large PNG; this leaves room for one while keeping what a
 * single call reads into memory bounded.
 */
export const MAX_SCREENSHOT_BYTES = 64 * 1024 * 1024;

const HEADER_BYTES = 12;
const CHUNK_BYTES = 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Whether `head` starts with the signature of a PNG, JPEG or WebP image. */
export function isScreenshotImageHeader(head: Buffer): boolean {
  const png = head.length >= PNG_SIGNATURE.length && PNG_SIGNATURE.every((b, i) => head[i] === b);
  const jpeg = head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  const webp =
    head.length >= 12 &&
    head.toString("latin1", 0, 4) === "RIFF" &&
    head.toString("latin1", 8, 12) === "WEBP";
  return png || jpeg || webp;
}

/** What a path that is not a regular file is, for the error. */
function kindOf(st: fs.Stats): string {
  if (st.isDirectory()) return "a directory";
  if (st.isFIFO()) return "a named pipe";
  if (st.isCharacterDevice()) return "a character device";
  if (st.isBlockDevice()) return "a block device";
  if (st.isSocket()) return "a socket";
  return "not a regular file";
}

function errorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return "no such file";
  if (code === "EACCES" || code === "EPERM") return "permission denied";
  return code ? `it could not be read (${code})` : "it could not be read";
}

/**
 * The bytes of the screenshot at `p`, or an error that says what a usable
 * file is. Its `cause` says which check the file failed.
 */
export function readScreenshotFile(p: string): Buffer {
  const refuse = (why: string): Error =>
    new Error(`Cannot use ${p} as a screenshot: it must be a readable PNG, JPEG or WebP file of at most 64 MiB.`, {
      cause: new Error(why),
    });
  const notRegular = (st: fs.Stats): Error => refuse(`it is ${kindOf(st)}, not a regular file`);
  const tooLarge = (size: number): Error => refuse(`it is ${size} bytes, over the ${MAX_SCREENSHOT_BYTES}-byte limit`);

  let real: string;
  let st: fs.Stats;
  try {
    real = fs.realpathSync(p);
    // stat does not open the file, so a named pipe or a device is refused
    // here without a read that would wait on it.
    st = fs.statSync(real);
  } catch (err) {
    throw refuse(errorCode(err));
  }
  if (!st.isFile()) throw notRegular(st);
  if (st.size > MAX_SCREENSHOT_BYTES) throw tooLarge(st.size);

  let fd: number;
  try {
    // Opened without waiting, and checked again once open, in case the
    // path was replaced between the check above and the open.
    fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  } catch (err) {
    throw refuse(errorCode(err));
  }
  const readAt = (buf: Buffer, position: number): number => {
    try {
      return fs.readSync(fd, buf, 0, buf.length, position);
    } catch (err) {
      throw refuse(errorCode(err));
    }
  };
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) throw notRegular(opened);
    if (opened.size > MAX_SCREENSHOT_BYTES) throw tooLarge(opened.size);

    const head = Buffer.alloc(HEADER_BYTES);
    const headLength = readAt(head, 0);
    if (!isScreenshotImageHeader(head.subarray(0, headLength))) {
      throw refuse("it is not a PNG, JPEG or WebP image");
    }

    // Read to the end, but no further than the limit: a file that grew
    // after the size check is refused the same way.
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, MAX_SCREENSHOT_BYTES + 1 - total));
      const n = readAt(chunk, total);
      if (n === 0) break;
      chunks.push(n === chunk.length ? chunk : chunk.subarray(0, n));
      total += n;
      if (total > MAX_SCREENSHOT_BYTES) throw tooLarge(total);
    }
    return Buffer.concat(chunks, total);
  } finally {
    fs.closeSync(fd);
  }
}
