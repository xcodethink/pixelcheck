/**
 * Screenshot paths that name something else than an ordinary image: each is
 * refused at once, with the same words for the caller, and a file that is
 * swapped or grows while it is read is refused as well.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What happens to the file between two steps of the reader, as another program could do it. */
const between = vi.hoisted(() => ({ afterCheck: undefined as (() => void) | undefined, afterOpen: undefined as (() => void) | undefined }));

vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return {
    ...real,
    statSync: (...args: Parameters<typeof real.statSync>) => {
      const found = real.statSync(...args);
      between.afterCheck?.();
      return found;
    },
    fstatSync: (fd: number) => {
      const found = real.fstatSync(fd);
      between.afterOpen?.();
      return found;
    },
  };
});

const { MAX_SCREENSHOT_BYTES, readScreenshotFile } = await import("../src/core/screenshot-file.js");

const POSIX = process.platform !== "win32";
const asRoot = process.getuid?.() === 0;

let folder: string;

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "shot-"));
});

afterEach(() => {
  between.afterCheck = undefined;
  between.afterOpen = undefined;
  fs.rmSync(folder, { recursive: true, force: true });
});

const at = (name: string): string => path.join(folder, name);
const png = (): Promise<Buffer> => sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 1, g: 2, b: 3 } } }).png().toBuffer();

/** Why `p` was refused: the caller reads the same sentence each time, the cause says which check it was. */
function refused(p: string): string {
  try {
    readScreenshotFile(p);
  } catch (err) {
    expect((err as Error).message).toBe(`Cannot use ${p} as a screenshot: it must be a readable PNG, JPEG or WebP file of at most 64 MiB.`);
    return ((err as Error).cause as Error).message;
  }
  throw new Error(`${p} was read`);
}

describe.skipIf(!POSIX)("a path that names no regular file", () => {
  it("is refused at once when it is a named pipe, which nothing writes to", () => {
    execFileSync("mkfifo", [at("pipe.png")]);
    expect(refused(at("pipe.png"))).toBe("it is a named pipe, not a regular file");
  });

  it("is refused when it is a socket of another program", async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(at("s"), resolve));
    try {
      expect(refused(at("s"))).toBe("it is a socket, not a regular file");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("is refused when it became a named pipe after the check, without waiting for a writer", async () => {
    fs.writeFileSync(at("a.png"), await png());
    between.afterCheck = () => {
      between.afterCheck = undefined;
      fs.unlinkSync(at("a.png"));
      execFileSync("mkfifo", [at("a.png")]);
    };
    expect(refused(at("a.png"))).toBe("it is a named pipe, not a regular file");
  });
});

describe("a file that cannot be read", () => {
  it.skipIf(!POSIX || asRoot)("is refused when this user may not read it", async () => {
    fs.writeFileSync(at("a.png"), await png(), { mode: 0o000 });
    expect(refused(at("a.png"))).toBe("permission denied");
  });

  it.skipIf(!POSIX)("is refused when its link leads back to itself", () => {
    fs.symlinkSync(at("b.png"), at("a.png"));
    fs.symlinkSync(at("a.png"), at("b.png"));
    expect(refused(at("a.png"))).toBe("it could not be read (ELOOP)");
  });
});

describe("the size limit", () => {
  /** A PNG by its first bytes, `size` bytes long; the rest takes no room on the disk. */
  const long = async (size: number): Promise<string> => {
    fs.writeFileSync(at("a.png"), await png());
    fs.truncateSync(at("a.png"), size);
    return at("a.png");
  };

  it("refuses a file over it, whatever the first bytes say", async () => {
    expect(refused(await long(MAX_SCREENSHOT_BYTES + 1))).toBe(`it is ${MAX_SCREENSHOT_BYTES + 1} bytes, over the ${MAX_SCREENSHOT_BYTES}-byte limit`);
  });

  it("refuses a file that grew over it after the first check, or while it is read", async () => {
    const p = await long(5_000);
    const grow = (): void => fs.truncateSync(p, MAX_SCREENSHOT_BYTES + 2);
    between.afterCheck = grow;
    expect(refused(p)).toBe(`it is ${MAX_SCREENSHOT_BYTES + 2} bytes, over the ${MAX_SCREENSHOT_BYTES}-byte limit`);
    between.afterCheck = undefined;
    fs.truncateSync(p, 5_000);
    between.afterOpen = grow;
    expect(refused(p)).toBe(`it is ${MAX_SCREENSHOT_BYTES + 1} bytes, over the ${MAX_SCREENSHOT_BYTES}-byte limit`);
  });

  it("returns a file of several megabytes whole", async () => {
    const p = await long(2 * 1024 * 1024 + 17);
    fs.appendFileSync(p, "the end");
    const read = readScreenshotFile(p);
    expect(read.length).toBe(2 * 1024 * 1024 + 24);
    expect(read.equals(fs.readFileSync(p))).toBe(true);
  });
});
