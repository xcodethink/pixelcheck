/**
 * Reports are written under `./reports` in the folder PixelCheck runs from,
 * usually the user's project. They hold screenshots, network logs, page text
 * and sometimes a browser profile, so the report folder gets a `.gitignore`
 * that ignores everything in it, unless that would hide more than reports.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { ensureReportsGitignore, isReportsOnlyDir, REPORTS_GITIGNORE } from "../src/core/report-dir.js";

let workspace: string;
let savedCwd: string;

beforeEach(() => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "report-dir-")));
  savedCwd = process.cwd();
  process.chdir(workspace);
});

afterEach(() => {
  process.chdir(savedCwd);
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("ensureReportsGitignore", () => {
  it("writes a .gitignore that ignores everything into a report folder", () => {
    const reports = path.join(workspace, "reports");
    fs.mkdirSync(reports);
    expect(ensureReportsGitignore(reports)).toBe(true);
    const text = fs.readFileSync(path.join(reports, ".gitignore"), "utf-8");
    expect(text).toBe(REPORTS_GITIGNORE);
    expect(text.split("\n")).toContain("*");
  });

  it("also covers a report folder that already holds earlier reports", () => {
    const reports = path.join(workspace, "reports");
    fs.mkdirSync(path.join(reports, "20261101_old_run"), { recursive: true });
    expect(ensureReportsGitignore("reports")).toBe(true);
    expect(fs.existsSync(path.join(reports, ".gitignore"))).toBe(true);
  });

  it("never replaces an existing .gitignore", () => {
    const reports = path.join(workspace, "reports");
    fs.mkdirSync(reports);
    fs.writeFileSync(path.join(reports, ".gitignore"), "keep-me\n");
    expect(ensureReportsGitignore(reports)).toBe(false);
    expect(fs.readFileSync(path.join(reports, ".gitignore"), "utf-8")).toBe("keep-me\n");
  });

  it("does nothing for a folder that does not exist", () => {
    expect(ensureReportsGitignore(path.join(workspace, "missing"))).toBe(false);
    expect(fs.existsSync(path.join(workspace, "missing"))).toBe(false);
  });

  it("refuses the working directory and any folder above it", () => {
    expect(isReportsOnlyDir(workspace)).toBe(false);
    expect(isReportsOnlyDir(".")).toBe(false);
    expect(isReportsOnlyDir(path.dirname(workspace))).toBe(false);
    expect(ensureReportsGitignore(".")).toBe(false);
    expect(fs.existsSync(path.join(workspace, ".gitignore"))).toBe(false);
  });

  it("refuses the home directory, the filesystem root and the top of a repository", () => {
    expect(isReportsOnlyDir(os.homedir())).toBe(false);
    expect(isReportsOnlyDir(path.parse(workspace).root)).toBe(false);
    const repo = path.join(workspace, "other-repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    expect(ensureReportsGitignore(repo)).toBe(false);
    expect(fs.existsSync(path.join(repo, ".gitignore"))).toBe(false);
  });

  it("looks through a link: a reports link to the working directory or a repository is refused", () => {
    fs.symlinkSync(workspace, path.join(workspace, "reports"), "dir");
    expect(isReportsOnlyDir("reports")).toBe(false);
    expect(ensureReportsGitignore("reports")).toBe(false);
    expect(fs.existsSync(path.join(workspace, ".gitignore"))).toBe(false);

    const repo = path.join(workspace, "other-repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.symlinkSync(repo, path.join(workspace, "repo-reports"), "dir");
    expect(ensureReportsGitignore("repo-reports")).toBe(false);
    expect(fs.existsSync(path.join(repo, ".gitignore"))).toBe(false);
  });

  it("still covers a reports link to a folder of its own", () => {
    const elsewhere = path.join(workspace, "store", "pixelcheck-reports");
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.symlinkSync(elsewhere, path.join(workspace, "reports"), "dir");
    expect(ensureReportsGitignore("reports")).toBe(true);
    expect(fs.existsSync(path.join(elsewhere, ".gitignore"))).toBe(true);
  });

  it("refuses the folder above a home directory that is itself a link", () => {
    const realHome = path.join(workspace, "volume", "me");
    fs.mkdirSync(realHome, { recursive: true });
    const users = path.join(workspace, "users");
    fs.mkdirSync(users);
    fs.symlinkSync(realHome, path.join(users, "me"), "dir");
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = path.join(users, "me");
    process.env.USERPROFILE = path.join(users, "me");
    try {
      expect(isReportsOnlyDir(users)).toBe(false);
      expect(ensureReportsGitignore(users)).toBe(false);
      expect(fs.existsSync(path.join(users, ".gitignore"))).toBe(false);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
