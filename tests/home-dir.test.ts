/**
 * Unit tests for src/core/home-dir.ts: where PixelCheck keeps its data.
 *
 * Covers:
 *   - PIXELCHECK_HOME, or ~/.pixelcheck/ when it is unset or empty
 *   - AUDIT_HOME, the name used before 1.0, is not read any more
 *   - One warning per process when only AUDIT_HOME is set, because the data
 *     is then in another folder than before
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as os from "node:os";
import * as path from "node:path";
import {
  isDefaultPixelcheckHome,
  pixelcheckHome,
  _resetHomeWarningForTests,
} from "../src/core/home-dir.js";
import { getLogger } from "../src/core/logger.js";

const DEFAULT = path.join(os.homedir(), ".pixelcheck");
const saved = { PIXELCHECK_HOME: process.env.PIXELCHECK_HOME, AUDIT_HOME: process.env.AUDIT_HOME };

beforeEach(() => {
  delete process.env.PIXELCHECK_HOME;
  delete process.env.AUDIT_HOME;
  _resetHomeWarningForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("pixelcheckHome", () => {
  it("returns PIXELCHECK_HOME when set", () => {
    process.env.PIXELCHECK_HOME = "/custom/pixelcheck";
    expect(pixelcheckHome()).toBe("/custom/pixelcheck");
    expect(isDefaultPixelcheckHome()).toBe(false);
  });

  it("defaults to ~/.pixelcheck/ when it is not set", () => {
    expect(pixelcheckHome()).toBe(DEFAULT);
    expect(isDefaultPixelcheckHome()).toBe(true);
  });

  it("treats an empty PIXELCHECK_HOME as unset", () => {
    process.env.PIXELCHECK_HOME = "";
    expect(pixelcheckHome()).toBe(DEFAULT);
    expect(isDefaultPixelcheckHome()).toBe(true);
  });

  it("does not read AUDIT_HOME", () => {
    process.env.AUDIT_HOME = "/legacy/audit";
    expect(pixelcheckHome()).toBe(DEFAULT);
    expect(isDefaultPixelcheckHome()).toBe(true);
    process.env.PIXELCHECK_HOME = "/custom/pixelcheck";
    expect(pixelcheckHome()).toBe("/custom/pixelcheck");
  });
});

describe("the warning about AUDIT_HOME", () => {
  it("says once that the variable is not read any more, and what to set", () => {
    const warn = vi.spyOn(getLogger("home-dir"), "warn");
    process.env.AUDIT_HOME = "/legacy/audit";
    pixelcheckHome();
    pixelcheckHome();
    pixelcheckHome();
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]![1]);
    expect(message).toContain("AUDIT_HOME is no longer read");
    expect(message).toContain("Set PIXELCHECK_HOME");
    expect(message).toContain(DEFAULT);
  });

  it("is not given when PIXELCHECK_HOME is set, when neither is, or when AUDIT_HOME is empty", () => {
    const warn = vi.spyOn(getLogger("home-dir"), "warn");
    pixelcheckHome();
    process.env.AUDIT_HOME = "";
    pixelcheckHome();
    process.env.AUDIT_HOME = "/legacy";
    process.env.PIXELCHECK_HOME = "/canonical";
    pixelcheckHome();
    expect(warn).not.toHaveBeenCalled();
  });
});
