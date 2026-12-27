/**
 * readScreenshotFile: the one reader for screenshot paths a caller gives.
 * tests/screenshot-path-capture.test.ts covers it through judge and compare;
 * these cases call it directly.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import sharp from "sharp";

import {
  readScreenshotFile,
  isScreenshotImageHeader,
  MAX_SCREENSHOT_BYTES,
} from "../src/core/screenshot-file.js";

const POSIX = process.platform !== "win32";

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "screenshot-file-"));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function solid() {
  return sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 1, g: 2, b: 3 } } });
}

/** What every refused path is told. Which check a file failed would tell the caller what is on the machine. */
const refusal = (p: string) => `Cannot use ${p} as a screenshot: it must be a readable PNG, JPEG or WebP file of at most 64 MiB.`;

/** The reason for refusing `p`, which stays on this side of the reply. */
function reasonFor(p: string): string {
  try {
    readScreenshotFile(p);
  } catch (err) {
    expect((err as Error).message).toBe(refusal(p));
    return ((err as Error).cause as Error).message;
  }
  throw new Error(`${p} was read`);
}

describe("readScreenshotFile", () => {
  it("returns the bytes of a PNG, a JPEG and a WebP image unchanged", async () => {
    for (const [name, bytes] of [
      ["a.png", await solid().png().toBuffer()],
      ["a.jpg", await solid().jpeg().toBuffer()],
      ["a.webp", await solid().webp().toBuffer()],
    ] as const) {
      const p = path.join(workspace, name);
      fs.writeFileSync(p, bytes);
      expect(readScreenshotFile(p).equals(bytes), name).toBe(true);
    }
  });

  it("refuses a directory", () => {
    expect(reasonFor(workspace)).toMatch(/is a directory, not a regular file/);
  });

  it("refuses a file that does not exist", () => {
    expect(reasonFor(path.join(workspace, "missing.png"))).toMatch(/no such file/);
  });

  it("answers a missing file and a private one in the same words", () => {
    const p = path.join(workspace, "file");
    const message = () => {
      try {
        readScreenshotFile(p);
      } catch (err) {
        return (err as Error).message;
      }
      return "read";
    };
    const missing = message();
    fs.writeFileSync(p, "private notes");
    expect(message()).toBe(missing);
  });

  it("refuses an empty file and a file that only starts like an image", () => {
    const empty = path.join(workspace, "empty.png");
    fs.writeFileSync(empty, "");
    expect(reasonFor(empty)).toMatch(/not a PNG, JPEG or WebP image/);
    const riff = path.join(workspace, "audio.webp");
    fs.writeFileSync(riff, Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVEfmt ")]));
    expect(reasonFor(riff)).toMatch(/not a PNG, JPEG or WebP image/);
  });

  it("does not repeat a refused file's text", () => {
    const p = path.join(workspace, "notes.txt");
    fs.writeFileSync(p, "private notes: first line\nsecond line\n");
    const reason = reasonFor(p);
    expect(reason).toMatch(/not a PNG, JPEG or WebP image/);
    expect(refusal(p) + reason).not.toMatch(/private notes|second line/);
  });

  it("states the size limit it uses", () => {
    expect(MAX_SCREENSHOT_BYTES).toBe(64 * 1024 * 1024);
  });

  it.skipIf(!POSIX)("refuses a character device such as /dev/zero without reading it", () => {
    expect(reasonFor("/dev/zero")).toMatch(/character device, not a regular file/);
  });
});

describe("isScreenshotImageHeader", () => {
  it("knows the PNG, JPEG and WebP signatures and nothing else", () => {
    expect(isScreenshotImageHeader(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    expect(isScreenshotImageHeader(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);
    expect(isScreenshotImageHeader(Buffer.from("RIFF\0\0\0\0WEBP", "latin1"))).toBe(true);
    expect(isScreenshotImageHeader(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(false);
    expect(isScreenshotImageHeader(Buffer.from("GIF89a"))).toBe(false);
    expect(isScreenshotImageHeader(Buffer.from("<svg xmlns="))).toBe(false);
  });
});
