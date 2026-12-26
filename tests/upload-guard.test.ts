/**
 * Which files an `upload` step may hand to a page: files of the project
 * folder, wherever a link leads, and none that usually hold passwords.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { checkUploads, MAX_UPLOAD_BYTES, MAX_UPLOAD_FILES, UploadRefusedError } from "../src/core/upload-guard.js";

const POSIX = process.platform !== "win32";

let root: string;
let project: string;

const write = (file: string, text = "x"): string => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};

const refusal = (...files: string[]): string => {
  try {
    checkUploads(files);
  } catch (err) {
    expect(err).toBeInstanceOf(UploadRefusedError);
    return (err as Error).message;
  }
  throw new Error(`${files.join(", ")} was accepted`);
};

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "upload-guard-")));
  project = path.join(root, "project");
  write(path.join(project, "files", "photo.png"), "a photo");
  write(path.join(root, "outside.txt"));
  vi.stubEnv("PIXELCHECK_UPLOAD_DIR", project);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a file of the project", () => {
  it("is found from the project folder, or by its whole path", () => {
    const photo = { path: path.join(project, "files", "photo.png"), name: "photo.png", bytes: 7 };
    expect(checkUploads(["files/photo.png"])).toEqual([photo]);
    expect(checkUploads([photo.path])).toEqual([photo]);
    expect(checkUploads(["files/../files/photo.png"])).toEqual([photo]);
  });

  it("is looked for in the working directory when no folder is set", () => {
    vi.stubEnv("PIXELCHECK_UPLOAD_DIR", "");
    vi.spyOn(process, "cwd").mockReturnValue(project);
    expect(checkUploads(["files/photo.png"])[0]!.name).toBe("photo.png");
    expect(refusal("../outside.txt")).toContain("the only folder files are uploaded from");
  });

  it.skipIf(!POSIX)("may be reached through a link inside the project", () => {
    fs.symlinkSync(path.join(project, "files"), path.join(project, "latest"));
    expect(checkUploads(["latest/photo.png"])[0]!.path).toBe(path.join(project, "files", "photo.png"));
  });

  it.each(["id_card.png", "keyboard.png", "environment.txt", ".envelope/letter.txt", "monkey"])("%s is no secret", (name) => {
    write(path.join(project, name));
    expect(checkUploads([name])).toHaveLength(1);
  });
});

describe("is refused, and no file is sent", () => {
  it("a file outside the project, however it is named", () => {
    const outside = path.join(root, "outside.txt");
    for (const name of [outside, "../outside.txt", "files/../../outside.txt"]) {
      expect(refusal(name)).toContain(`it is not in ${project}`);
      expect(refusal(name)).toContain("No file was sent to the page.");
    }
  });

  it("a folder whose name only starts like the project's", () => {
    write(path.join(root, "project-secret", "a.txt"));
    expect(refusal("../project-secret/a.txt")).toContain("it is not in");
  });

  it("without saying whether a file outside exists", () => {
    const there = refusal("../outside.txt").replace("outside", "NAME");
    expect(refusal("../missing.txt").replace("missing", "NAME")).toBe(there);
  });

  it.skipIf(!POSIX)("a link in the project that leads outside", () => {
    fs.symlinkSync(path.join(root, "outside.txt"), path.join(project, "inside.txt"));
    fs.symlinkSync(root, path.join(project, "up"));
    expect(refusal("inside.txt")).toContain("it is not in");
    expect(refusal("up/outside.txt")).toContain("it is not in");
  });

  it.each([
    ".env",
    ".env.local",
    ".ENV",
    "certs/server.pem",
    "server.key",
    "cert.p12",
    "id_rsa",
    "id_ed25519.pub",
    "id_work",
    ".npmrc",
    ".netrc",
    "login.keychain-db",
    ".git/config",
    ".ssh/config",
    "backup/.aws/credentials",
  ])("%s", (name) => {
    write(path.join(project, name));
    expect(refusal(name)).toMatch(/usually holds passwords or keys|it is in a \.\w+ folder/);
  });

  it.skipIf(!POSIX)("a link to such a file under another name", () => {
    write(path.join(project, ".env"));
    fs.symlinkSync(path.join(project, ".env"), path.join(project, "notes.txt"));
    expect(refusal("notes.txt")).toContain("passwords or keys");
  });

  it("a folder, and a file that is not there", () => {
    expect(refusal("files")).toContain("it is a folder. Name the files in it");
    expect(refusal("files/none.png")).toContain("there is no such file");
  });

  it("a file over the size limit", () => {
    const big = path.join(project, "big.bin");
    fs.closeSync(fs.openSync(big, "w"));
    fs.truncateSync(big, MAX_UPLOAD_BYTES);
    expect(checkUploads(["big.bin"])[0]!.bytes).toBe(MAX_UPLOAD_BYTES);
    fs.truncateSync(big, MAX_UPLOAD_BYTES + 1);
    expect(refusal("big.bin")).toContain("it is 51 MB, and the most is 50 MB");
  });

  it("no file, or too many", () => {
    expect(refusal()).toContain("name at least one file");
    expect(refusal(...Array<string>(MAX_UPLOAD_FILES + 1).fill("files/photo.png"))).toContain("at most 10");
  });

  it("all of them when one is", () => {
    expect(refusal("files/photo.png", "../outside.txt")).toContain('"../outside.txt" was not uploaded');
  });
});

describe("a folder that is no project", () => {
  it.each([
    ["the home folder", () => os.homedir()],
    ["one above it", () => path.dirname(os.homedir())],
    ["the root", () => path.parse(os.homedir()).root],
  ])("%s is not uploaded from", (_name, folder) => {
    vi.stubEnv("PIXELCHECK_UPLOAD_DIR", "");
    vi.spyOn(process, "cwd").mockReturnValue(folder());
    expect(refusal("a.txt")).toContain("Set PIXELCHECK_UPLOAD_DIR in the environment PixelCheck runs in");
    vi.stubEnv("PIXELCHECK_UPLOAD_DIR", folder());
    expect(refusal("a.txt")).toContain("PIXELCHECK_UPLOAD_DIR is the home folder or one above it");
  });
});
