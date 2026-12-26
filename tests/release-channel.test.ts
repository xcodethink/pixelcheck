import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

/**
 * Release channel contract.
 *
 * Pushing a version tag must not put a build in front of every user at once.
 * A tag publishes to npm under the `next` dist-tag; promoting it to `latest`,
 * marking the GitHub Release as latest and publishing the MCP Registry entry
 * are separate, manual steps taken after the build has been checked.
 *
 * Three workflows fire on a tag push and each of them is a publishing
 * channel: release.yml (npm), publish-mcp.yml (MCP Registry) and sbom.yml
 * (GitHub Release, which GitHub marks "Latest" unless told otherwise). These
 * tests read the workflow files, because a pull request never runs a
 * tag-triggered workflow and a mistake here would only show during a release
 * that cannot be taken back.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOWS = path.join(REPO_ROOT, ".github/workflows");

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Workflow {
  on?: Record<string, unknown> | string | string[];
  env?: Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs?: Record<string, { needs?: string; permissions?: Record<string, string>; steps?: Step[] }>;
}

function load(file: string): Workflow {
  return parse(fs.readFileSync(path.join(WORKFLOWS, file), "utf8")) as Workflow;
}

function steps(wf: Workflow): Step[] {
  return Object.values(wf.jobs ?? {}).flatMap((j) => j.steps ?? []);
}

function triggers(wf: Workflow): string[] {
  const on = wf.on;
  if (on === undefined) return [];
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on;
  return Object.keys(on);
}

/**
 * Every `npm publish` invocation in a run script, one per line. Only lines
 * where it runs as a command count (start of line, or after `&&`, `||`, `;`,
 * `$(`), so an `echo "... npm publish failed"` message is not mistaken for one.
 */
function publishCommands(run: string): string[] {
  return run
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => !l.startsWith("#") && /(^|&&|\|\||;|\$\()\s*npm publish\b/.test(l));
}

const workflowFiles = fs.readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));

describe("release channel: a tag push publishes to next, not latest", () => {
  it("release.yml sets the npm dist-tag to next in one place", () => {
    const wf = load("release.yml");
    expect(wf.env?.NPM_DIST_TAG).toBe("next");
  });

  it("both publish paths in release.yml pass the dist-tag (real publish and rehearsal)", () => {
    const wf = load("release.yml");
    const cmds = steps(wf).flatMap((s) => (s.run ? publishCommands(s.run) : []));
    // One real publish and one dry run. If either disappears, the rehearsal
    // no longer proves what the release does.
    expect(cmds.some((c) => !c.includes("--dry-run"))).toBe(true);
    expect(cmds.some((c) => c.includes("--dry-run"))).toBe(true);
    for (const c of cmds) {
      expect(c, `npm publish without the dist-tag: ${c}`).toContain('--tag "$NPM_DIST_TAG"');
    }
  });

  it("no workflow publishes to npm without an explicit dist-tag", () => {
    // Without --tag, npm publishes to latest. A second publish path added
    // later must not reopen that route.
    for (const file of workflowFiles) {
      for (const s of steps(load(file))) {
        for (const c of s.run ? publishCommands(s.run) : []) {
          expect(c, `${file}: ${c}`).toMatch(/--tag\s/);
        }
      }
    }
  });

  it("no workflow moves the latest dist-tag (promotion is a manual step)", () => {
    for (const file of workflowFiles) {
      for (const s of steps(load(file))) {
        expect(s.run ?? "", `${file} runs npm dist-tag`).not.toMatch(/\bnpm dist-tag\b/);
      }
    }
  });
});

describe("release channel: only the job that uploads the tarball can publish", () => {
  const wf = load("release.yml");
  const canPublish = Object.entries(wf.jobs ?? {}).filter(([, j]) => j.permissions?.["id-token"] === "write");

  it("grants the publishing permission to one job, not to the workflow", () => {
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(canPublish.map(([name]) => name)).toEqual(["publish"]);
    expect(wf.jobs?.publish?.needs).toBe("package");
  });

  it("runs no project or dependency code in that job", () => {
    const publish = wf.jobs?.publish?.steps ?? [];
    expect(publish.some((s) => (s.uses ?? "").startsWith("actions/checkout"))).toBe(false);
    for (const s of publish) {
      for (const line of (s.run ?? "").split("\n").filter((l) => /\bnpm (?:ci|install|i|run|test|exec|publish)\b|\bnpx\b/.test(l))) {
        expect(line, `${s.name}: ${line}`).toContain("--ignore-scripts");
        expect(line).not.toMatch(/\bnpm (?:ci|run|test|exec)\b|\bnpx\b/);
      }
    }
  });

  it("checks the tarball against the hash the test job reported before it publishes", () => {
    const publish = wf.jobs?.publish?.steps ?? [];
    const check = publish.findIndex((s) => /sha256sum -c/.test(s.run ?? ""));
    const upload = publish.findIndex((s) => publishCommands(s.run ?? "").length > 0);
    expect(check).toBeGreaterThan(-1);
    expect(upload).toBeGreaterThan(check);
  });

  it("installs one exact npm version", () => {
    expect(String(wf.env?.NPM_VERSION)).toMatch(/^\d+\.\d+\.\d+$/);
    for (const s of steps(wf)) {
      for (const m of (s.run ?? "").matchAll(/npm install -g [^\n]*/g)) expect(m[0]).toContain('"npm@$NPM_VERSION"');
    }
  });
});

describe("workflows: typed-in values never become part of a script", () => {
  it("no run script expands a workflow input", () => {
    for (const file of workflowFiles) {
      for (const s of steps(load(file))) {
        expect(s.run ?? "", `${file}: ${s.name}`).not.toMatch(/\$\{\{[^}]*\binputs\b[^}]*\}\}/);
      }
    }
  });
});

describe("release channel: the MCP Registry entry is published by hand", () => {
  it("publish-mcp.yml has no push trigger, only manual dispatch", () => {
    const t = triggers(load("publish-mcp.yml"));
    expect(t).not.toContain("push");
    expect(t).toContain("workflow_dispatch");
  });

  it("publish-mcp.yml installs a pinned mcp-publisher and checks its SHA-256", () => {
    // `releases/latest` once resolved to an upstream release with no assets,
    // which broke a publish that cannot be retried from the tag's workflow.
    const install = steps(load("publish-mcp.yml")).find((s) => s.name === "Install mcp-publisher");
    expect(install).toBeDefined();
    const run = install?.run ?? "";
    const env = install?.env ?? {};
    expect(run).not.toMatch(/releases\/latest/);
    expect(env.MCP_PUBLISHER_VERSION ?? "").toMatch(/^v\d+\.\d+\.\d+$/);
    expect(env.MCP_PUBLISHER_SHA256 ?? "").toMatch(/^[0-9a-f]{64}$/);
    expect(run).toContain("releases/download/${MCP_PUBLISHER_VERSION}/");
    expect(run).toMatch(/sha256sum -c/);
  });
});

describe("release channel: the GitHub Release is not marked latest on tag push", () => {
  it("sbom.yml creates the release with make_latest false", () => {
    const release = steps(load("sbom.yml")).filter((s) =>
      (s.uses ?? "").startsWith("softprops/action-gh-release"),
    );
    expect(release.length).toBeGreaterThan(0);
    for (const s of release) {
      expect(String(s.with?.make_latest)).toBe("false");
    }
  });

  it("every workflow that creates a GitHub Release opts out of latest", () => {
    for (const file of workflowFiles) {
      for (const s of steps(load(file))) {
        if ((s.uses ?? "").startsWith("softprops/action-gh-release")) {
          expect(String(s.with?.make_latest), `${file} creates a release`).toBe("false");
        }
        expect(s.run ?? "", `${file} runs gh release create`).not.toMatch(/\bgh release create\b(?![^\n]*--latest=false)/);
      }
    }
  });
});
