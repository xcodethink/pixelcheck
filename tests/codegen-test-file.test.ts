/**
 * Where a generated test may be written: into the project, as a new test
 * file, and all of it or nothing.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What happens when a file gets its name, in place of the real thing. */
const naming = vi.hoisted(() => ({ link: undefined as (() => void) | undefined, rename: undefined as (() => void) | undefined }));

vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return {
    ...real,
    linkSync: (from: string, to: string) => {
      naming.link?.();
      real.linkSync(from, to);
    },
    renameSync: (from: string, to: string) => {
      naming.rename?.();
      real.renameSync(from, to);
    },
  };
});

import { checkTestFile, TestFileError, writeTestFile } from "../src/core/codegen/test-file.js";

let root: string;
let project: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pixelcheck-testfile-")));
  project = path.join(root, "project");
  fs.mkdirSync(project);
  vi.spyOn(process, "cwd").mockReturnValue(project);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  naming.link = naming.rename = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

const put = (file: string, text = "mine"): void => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};
const read = (file: string): string => fs.readFileSync(path.join(project, file), "utf-8");
const everything = (dir: string): string[] => fs.readdirSync(dir, { recursive: true }).map(String).sort();
const refusal = (file: string, overwrite = false): string => {
  try {
    checkTestFile({ file, overwrite });
  } catch (err) {
    expect(err).toBeInstanceOf(TestFileError);
    return (err as Error).message;
  }
  throw new Error(`${file} was accepted`);
};

describe("which file a test can be saved in", () => {
  it.each(["tests/e2e/checkout.spec.ts", "checkout.test.ts", "./a/../b.spec.ts"])("accepts %s", (file) => {
    expect(checkTestFile({ file }).path).toBe(path.resolve(project, file));
  });

  it("accepts a full path in the project, and names it from there", () => {
    expect(checkTestFile({ file: path.join(project, "tests", "a.spec.ts") }).shown).toBe("tests/a.spec.ts");
  });

  it.each(["checkout.ts", "checkout.spec.js", "checkout.spec.tsx", "tests/", "", ".spec.ts/x", "playwright.config.ts"])("refuses %j, which is no test file", (file) => {
    expect(refusal(file)).toMatch(/\.spec\.ts/);
  });

  it.each(["../out.spec.ts", "/tmp/out.spec.ts", "tests/../../out.spec.ts"])("refuses %s, outside the project", (file) => {
    expect(refusal(file)).toMatch(/not in/);
  });

  it.each(["node_modules/x/a.spec.ts", ".git/hooks/a.spec.ts"])("refuses %s", (file) => {
    expect(refusal(file)).toMatch(/not a place for tests/);
  });

  it("refuses a file that is there, unless it is to be replaced", () => {
    put("project/a.spec.ts");
    expect(refusal("a.spec.ts")).toMatch(/already there.*overwrite: true/s);
    expect(checkTestFile({ file: "a.spec.ts", overwrite: true }).path).toBe(path.join(project, "a.spec.ts"));
  });

  it("refuses a folder that leads out of the project", () => {
    fs.mkdirSync(path.join(root, "elsewhere"));
    fs.symlinkSync(path.join(root, "elsewhere"), path.join(project, "tests"));
    expect(refusal("tests/a.spec.ts")).toMatch(/not in/);
    expect(refusal("tests/deeper/a.spec.ts", true)).toMatch(/not in/);
    fs.symlinkSync(path.join(root, "nowhere"), path.join(project, "e2e"));
    expect(refusal("e2e/a.spec.ts")).toMatch(/not in/);
  });

  it("refuses a file that is a link, also with overwrite", () => {
    put("other.spec.ts");
    fs.symlinkSync(path.join(root, "other.spec.ts"), path.join(project, "a.spec.ts"));
    fs.symlinkSync(path.join(root, "gone.spec.ts"), path.join(project, "b.spec.ts"));
    expect(refusal("a.spec.ts", true)).toMatch(/link/);
    expect(refusal("b.spec.ts", true)).toMatch(/link/);
  });

  it("refuses a file where a folder would have to be", () => {
    put("project/e2e");
    expect(refusal("e2e/a.spec.ts")).toMatch(/e2e is a file/);
    expect(refusal("e2e/deeper/a.spec.ts")).toMatch(/e2e is a file/);
  });

  it("refuses a folder by that name", () => {
    fs.mkdirSync(path.join(project, "a.spec.ts"));
    expect(refusal("a.spec.ts", true)).toMatch(/not a file/);
  });

  it("refuses to write when PixelCheck was not started in a project", () => {
    vi.stubEnv("HOME", project);
    vi.stubEnv("USERPROFILE", project);
    expect(refusal("a.spec.ts")).toMatch(/not in a project/);
  });
});

describe("writing it", () => {
  it("makes the folders and leaves nothing else behind", () => {
    writeTestFile({ file: "tests/e2e/a.spec.ts" }, "code");
    expect(read("tests/e2e/a.spec.ts")).toBe("code");
    expect(everything(project)).toEqual(["tests", "tests/e2e", "tests/e2e/a.spec.ts"].map((p) => p.replaceAll("/", path.sep)));
  });

  it("replaces a file only when told to", () => {
    put("project/a.spec.ts");
    expect(() => writeTestFile({ file: "a.spec.ts" }, "code")).toThrow(TestFileError);
    expect(read("a.spec.ts")).toBe("mine");
    writeTestFile({ file: "a.spec.ts", overwrite: true }, "code");
    expect(read("a.spec.ts")).toBe("code");
    expect(everything(project)).toEqual(["a.spec.ts"]);
  });

  it("does not replace a file that appeared after the check", () => {
    naming.link = () => put("project/a.spec.ts");
    expect(() => writeTestFile({ file: "a.spec.ts" }, "code")).toThrow(/already there/);
    expect(read("a.spec.ts")).toBe("mine");
    expect(everything(project)).toEqual(["a.spec.ts"]);
  });

  it("leaves the old file whole, and no part of the new one, when writing fails", () => {
    put("project/a.spec.ts");
    naming.rename = () => {
      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    };
    expect(() => writeTestFile({ file: "a.spec.ts", overwrite: true }, "code")).toThrow(/ENOSPC/);
    expect(read("a.spec.ts")).toBe("mine");
    expect(everything(project)).toEqual(["a.spec.ts"]);
  });

  it("works on a disk without hard links", () => {
    naming.link = () => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    };
    writeTestFile({ file: "a.spec.ts" }, "code");
    expect(read("a.spec.ts")).toBe("code");
    expect(everything(project)).toEqual(["a.spec.ts"]);
  });
});
