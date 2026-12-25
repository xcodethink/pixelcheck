/**
 * Every capture `act` saves in one call gets a file of its own.
 *
 * A screenshot step wrote `<label>.png` and the final capture wrote
 * `screenshot.png`, without looking at what was already there. Two steps
 * labelled `shot` wrote the same file, so the first step's path, hash and
 * size described an image that was no longer on disk; a step labelled
 * `screenshot` was overwritten by the final capture; and labels that come
 * out the same once cleaned up (`a/b c`, `a?b?c`) shared a file. A later
 * capture now gets `-2`, `-3` and so on, the way the viewport capture of
 * a wide page already did.
 *
 * The stand-in page answers each screenshot with a different image, so a
 * file that was written over no longer matches what its step reported.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Page } from "playwright";

import { act, type ActStep, type PlaywrightOpenFn } from "../src/core/primitives/act.js";
import { freeCapturePath } from "../src/core/page-capture.js";

/** The first 33 bytes of a PNG: signature plus an IHDR chunk with the given size. */
function pngHeader(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

/** A page with no scripting whose every screenshot is a new image size. */
function openDistinctShots(): PlaywrightOpenFn {
  let shots = 0;
  const page = {
    url: () => "https://example.test/",
    title: async () => "Stub",
    screenshot: async () => {
      shots++;
      return pngHeader(100 + shots, 50 + shots);
    },
    waitForTimeout: async () => {},
    evaluate: async () => {
      throw new Error("no page scripting in this stub");
    },
  } as unknown as Page;
  return async () => ({ page, context: null, consoleErrors: [], close: async () => {} });
}

function sha256(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

let workspace: string;
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "act-shot-names-"));
});
afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("act: captures in one call do not overwrite each other", () => {
  const steps: ActStep[] = [
    { type: "screenshot", label: "shot", full_page: false },
    { type: "screenshot", label: "shot", full_page: false },
    { type: "screenshot", label: "screenshot", full_page: false },
    { type: "screenshot", label: "a/b c" },
    { type: "screenshot", label: "a?b?c" },
  ];

  it("gives each step and the final capture a file of its own", async () => {
    const r = await act({
      url: "https://example.test/",
      steps,
      includeDom: false,
      artifactsRoot: workspace,
      _open: openDistinctShots(),
    });
    expect(r.status).toBe("ok");
    const names = [...r.steps.map((s) => s.screenshot?.path), r.screenshot?.path].map((p) => path.basename(p ?? ""));
    expect(names).toEqual(["shot.png", "shot-2.png", "screenshot.png", "a-b-c.png", "a-b-c-2.png", "screenshot-2.png"]);
  });

  it("each reported hash and size still describes the file at its path", async () => {
    const r = await act({
      url: "https://example.test/",
      steps,
      includeDom: false,
      artifactsRoot: workspace,
      _open: openDistinctShots(),
    });
    const shots = [...r.steps.map((s) => s.screenshot), r.screenshot];
    const problems: string[] = [];
    shots.forEach((shot, i) => {
      if (!shot) {
        problems.push(`capture ${i}: none`);
        return;
      }
      if (sha256(shot.path) !== shot.sha256) problems.push(`capture ${i}: ${path.basename(shot.path)} was written over`);
      if (fs.readFileSync(`${shot.path}.sha256`, "utf8").trim() !== shot.sha256) {
        problems.push(`capture ${i}: sidecar does not match`);
      }
      const head = fs.readFileSync(shot.path);
      if (head.readUInt32BE(16) !== shot.width || head.readUInt32BE(20) !== shot.height) {
        problems.push(`capture ${i}: reported ${shot.width}x${shot.height}`);
      }
    });
    expect(problems).toEqual([]);
    // Five step captures and the final one, each with a different image.
    expect(new Set(shots.map((s) => s?.sha256)).size).toBe(6);
  });
});

describe("freeCapturePath", () => {
  it("is <stem>.png until that is taken, then -2, -3", () => {
    expect(freeCapturePath(workspace, "shot")).toBe(path.join(workspace, "shot.png"));
    fs.writeFileSync(path.join(workspace, "shot.png"), "first");
    expect(freeCapturePath(workspace, "shot")).toBe(path.join(workspace, "shot-2.png"));
    fs.writeFileSync(path.join(workspace, "shot-2.png"), "second");
    expect(freeCapturePath(workspace, "shot")).toBe(path.join(workspace, "shot-3.png"));
  });
});
