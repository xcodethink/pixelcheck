/**
 * A screenshot_path the caller gives to `judge` or `compare` is read only
 * when it is a PNG, JPEG or WebP image.
 *
 * The path can name any file. Before, any readable file was read whole,
 * hashed and, when small, sent to the vision model labeled as a PNG; a
 * named pipe kept the read waiting forever, and the MCP server with it.
 * Now a path that is not a regular file, is too large, or does not start
 * like an image is refused before anything is sent, and the error does not
 * repeat the file's contents.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import sharp from "sharp";

import { judge } from "../src/core/primitives/judge.js";
import { compare } from "../src/core/primitives/compare.js";
import type { VisionRequest } from "../src/core/llm.js";

const POSIX = process.platform !== "win32";
const REPO = path.resolve(__dirname, "..");
const SECRET = "private-line-that-must-not-reach-the-model";
/** What every unusable path is told, whatever is there. */
const NOT_AN_IMAGE = /as a screenshot: it must be a readable PNG, JPEG or WebP file of at most 64 MiB\.$/;

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "screenshot-path-"));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function solid() {
  return sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 30, g: 120, b: 200 } } });
}

/** The media type the bytes really are, from their first bytes. */
function realType(buf: Buffer): string {
  if (buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return "unknown";
}

/** A vision stub that scores the one custom criterion and records each request. */
function recordingVision() {
  const requests: VisionRequest[] = [];
  const fn = async (req: VisionRequest) => {
    requests.push(req);
    return {
      text: JSON.stringify({
        verdicts: [{ criterion_id: "clarity", score: 7, rationale: "Readable.", evidence: [] }],
        findings: [],
        per_criterion: [],
        overall_winner: "tie",
      }),
      inputTokens: 1,
      outputTokens: 1,
      costUsd: 0,
    };
  };
  return { fn, requests };
}

const CRITERIA = [{ id: "clarity", label: "Clarity", description: "Is the page clear?" }];

function capture(screenshotPath: string) {
  return { url_final: "https://example.com/", title: "Example", screenshot_path: screenshotPath };
}

async function judgeCapture(screenshotPath: string) {
  const vision = recordingVision();
  const r = await judge({
    capture: capture(screenshotPath),
    rubrics: ["custom"],
    customCriteria: CRITERIA,
    cache: false,
    artifactsRoot: workspace,
    _callVision: vision.fn,
  });
  return { r, requests: vision.requests };
}

function writeText(name: string): string {
  const p = path.join(workspace, name);
  fs.writeFileSync(p, `${SECRET}\nsecond line of a private note\n`);
  return p;
}

describe("judge reads a screenshot_path that is an image", () => {
  it("judges a PNG as before", async () => {
    const p = path.join(workspace, "page.png");
    fs.writeFileSync(p, await solid().png().toBuffer());
    const { r, requests } = await judgeCapture(p);
    expect(r.status).toBe("ok");
    expect(r.screenshot?.bytes).toBe(fs.statSync(p).size);
    expect(requests).toHaveLength(1);
  });

  it("sends a JPEG and a WebP labeled as the type of the bytes sent", async () => {
    for (const [name, bytes] of [
      ["page.jpg", await solid().jpeg().toBuffer()],
      ["page.webp", await solid().webp().toBuffer()],
    ] as const) {
      const p = path.join(workspace, name);
      fs.writeFileSync(p, bytes);
      const { r, requests } = await judgeCapture(p);
      expect(r.status, name).toBe("ok");
      const images = requests[0]?.images ?? [];
      expect(images.length, name).toBeGreaterThan(0);
      for (const img of images) {
        expect(img.mediaType, name).toBe(realType(Buffer.from(img.base64, "base64")));
      }
    }
  });

  it.skipIf(!POSIX)("follows a link to an image", async () => {
    const target = path.join(workspace, "real.png");
    fs.writeFileSync(target, await solid().png().toBuffer());
    const link = path.join(workspace, "link.png");
    fs.symlinkSync(target, link);
    const { r, requests } = await judgeCapture(link);
    expect(r.status).toBe("ok");
    expect(requests).toHaveLength(1);
  });
});

describe("judge and compare refuse a screenshot_path that is not an image", () => {
  it("judge refuses a text file, sends nothing and does not repeat its text", async () => {
    const { r, requests } = await judgeCapture(writeText("notes.png"));
    expect(r.status).toBe("error");
    expect(r.error).toMatch(NOT_AN_IMAGE);
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(requests).toHaveLength(0);
  });

  it.skipIf(!POSIX)("judge refuses a link to a file that is not an image", async () => {
    const link = path.join(workspace, "link.png");
    fs.symlinkSync(writeText("secret.txt"), link);
    const { r, requests } = await judgeCapture(link);
    expect(r.status).toBe("error");
    expect(r.error).toMatch(NOT_AN_IMAGE);
    expect(requests).toHaveLength(0);
  });

  it("judge refuses a file over the size limit before reading it", async () => {
    const p = path.join(workspace, "huge.png");
    fs.writeFileSync(p, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    // A sparse file just over 64 MiB: no disk is used for the gap.
    fs.truncateSync(p, 64 * 1024 * 1024 + 1);
    const { r, requests } = await judgeCapture(p);
    expect(r.status).toBe("error");
    expect(r.error).toMatch(NOT_AN_IMAGE);
    expect(requests).toHaveLength(0);
  });

  // Fast mode reads both captures itself for its one vision call. (The
  // default mode hands each capture to judge, covered above; its judge
  // calls take no vision stub, so it is not run here.)
  it("compare refuses a text file, sends nothing and does not repeat its text", async () => {
    const vision = recordingVision();
    const p = writeText("notes.png");
    const r = await compare({
      a: { capture: capture(p) },
      b: { capture: capture(p) },
      mode: "fast",
      customCriteria: CRITERIA,
      rubrics: ["custom"],
      artifactsRoot: workspace,
      _callVision: vision.fn,
    });
    expect(r.status).toBe("error");
    expect(r.error).toMatch(NOT_AN_IMAGE);
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(vision.requests).toHaveLength(0);
  });
});

/**
 * The reply must not tell whether a file is there, nor give a hash of it
 * that could be compared with the hash of a guessed content.
 */
describe("a reply about a path that is not an image", () => {
  /** What differs between any two calls: the run's folder and the times. */
  function comparable(reply: unknown, target: string): string {
    return JSON.stringify(reply)
      .replaceAll(JSON.stringify(target).slice(1, -1), "<path>")
      .replace(/\d{4}-\d\d-\d\dT[\d:.-]+Z(?:-[0-9a-f]+)?/g, "<time>")
      .replace(/"(\w*(?:duration|elapsed|latency)\w*)":\d+/g, '"$1":0');
  }

  async function compareCapture(target: string) {
    return compare({
      a: { capture: capture(target) },
      b: { capture: capture(target) },
      mode: "fast",
      customCriteria: CRITERIA,
      rubrics: ["custom"],
      artifactsRoot: workspace,
      _callVision: recordingVision().fn,
    });
  }

  for (const [tool, call] of [
    ["judge", async (target: string) => (await judgeCapture(target)).r],
    ["compare", compareCapture],
  ] as const) {
    it(`${tool} says the same of a text file and of no file, with no hash`, async () => {
      const text = writeText("notes.png");
      const missing = path.join(workspace, "nothing.png");
      const ofText = comparable(await call(text), text);
      expect(ofText).toBe(comparable(await call(missing), missing));
      expect(ofText).toContain("as a screenshot: it must be a readable");
      expect(ofText).not.toMatch(/sha256|[0-9a-f]{64}/);
    });
  }
});

/**
 * A plain read of a named pipe waits until something writes to it, and it
 * blocks the whole process. The call runs in a child process with a time
 * limit so that, if it waits, the child is ended and the test fails instead
 * of hanging. The answer takes under a second here; a slow CI machine took
 * more than eight to start the child alone.
 */
describe.skipIf(!POSIX)("a named pipe as screenshot_path", () => {
  function runProbe(mode: "judge" | "compare", target: string) {
    const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
    const started = Date.now();
    const r = spawnSync(
      process.execPath,
      [tsxCli, path.join(REPO, "tests/fixtures/screenshot-path/probe.ts"), mode, target, workspace],
      {
        cwd: REPO,
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, PIXELCHECK_HOME: path.join(workspace, "home"), AUDIT_RESULT_CACHE_DISABLED: "1" },
      },
    );
    const lines = (r.stdout ?? "").trim().split("\n");
    let reply: { status?: string; error?: string; visionCalls?: number } = {};
    try {
      reply = JSON.parse(lines[lines.length - 1] ?? "") as typeof reply;
    } catch {
      // No reply: the child was ended or failed; the assertions say so.
    }
    return { r, reply, ms: Date.now() - started };
  }

  for (const mode of ["judge", "compare"] as const) {
    it(`${mode} refuses it without waiting`, { timeout: 75_000 }, () => {
      const pipe = path.join(workspace, "pipe.png");
      spawnSync("mkfifo", [pipe]);
      expect(fs.statSync(pipe).isFIFO()).toBe(true);
      const { r, reply } = runProbe(mode, pipe);
      expect(r.signal, `the call waited on the pipe until it was ended\n${r.stderr}`).toBeNull();
      expect(reply.status).toBe("error");
      expect(reply.error).toMatch(NOT_AN_IMAGE);
      expect(reply.visionCalls).toBe(0);
    });
  }
});
