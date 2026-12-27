/**
 * What `evidence.md` says about the less usual parts of a walk: a call that
 * failed, answers that were made up, a page that asks for a password, a
 * browser that was replaced, a record that was full. A reader must be able to
 * tell each of them from the ordinary.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { described } from "../src/core/caller-audit/recorder.js";
import { exportEvidence } from "../src/core/evidence/export.js";
import { forgetEvidence, LIMITS, SessionEvidence, type EvidenceResult, type Observed } from "../src/core/evidence/record.js";
import { findSecret } from "./helpers/find-secret.js";

const SHOP = "https://shop.example";
let work: string;
let shots = 0;

beforeEach(() => {
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "evidence-document-")));
  vi.stubEnv("PIXELCHECK_HOME", path.join(work, "home"));
  forgetEvidence();
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(work, { recursive: true, force: true });
});

function shot(): { path: string; sha256: string } {
  const file = path.join(work, `${shots++}.png`);
  fs.writeFileSync(file, file);
  return { path: file, sha256: crypto.createHash("sha256").update(file).digest("hex") };
}

const result = (at: string, over: Partial<EvidenceResult> = {}): EvidenceResult => ({
  status: "ok", url_final: `${SHOP}${at}`, title: "", duration_ms: 1, console: { errors: [] }, screenshot: shot(),
  dom: { headings: [], summary: "" }, ...over,
});
const seen = (at: string, over: Partial<Observed> = {}): Observed => ({
  documents: [{ url: `${SHOP}${at}`, status: 200 }], links: [], requests: [], signInForm: false, ...over,
});

async function documentOf(e: SessionEvidence): Promise<{ text: string; folder: string }> {
  const { folder } = await exportEvidence(e);
  return { text: fs.readFileSync(path.join(folder, "evidence.md"), "utf8"), folder };
}

describe("the document of a session", () => {
  it("tells what was unusual about a page and a call", async () => {
    const e = new SessionEvidence("shop");
    const link = (url: string, text: string) => ({ url, text });
    e.add({ tool: "see", url: `${SHOP}/` }, result("/"), seen("/", { links: [link(`${SHOP}/login`, ""), link("https://pay.example/a", "Pay"), link("https://pay.example/b", "Pay")] }));
    e.add({ tool: "see", url: `${SHOP}/login` }, result("/login", { mocks: { active: ["**/api/*"] } } as Partial<EvidenceResult>), seen("/login", { signInForm: true }));
    e.interrupted("The session was closed and opened again.");
    e.add({ tool: "see" }, result("/login", { status: "error", error: "the page | did not answer", screenshot: null, dom: null }), seen("/login", { documents: [] }));
    e.addRequest({ method: "GET", url: `${SHOP}/api/me`, status: null, mocked: true }, "s2");

    const { text } = await documentOf(e);
    expect(text).toContain("- Linked from: `https://shop.example/` (s1)");
    expect(text).toContain("- It asks for a password.");
    expect(text).toContain("- Seen with made-up answers in place of the site's, or offline.");
    expect(text).toContain("Every page that was found was seen.");
    expect(text).toContain("Links also lead to other sites, which were not looked at:\n\n- `pay.example` (2)");
    expect(text).toContain("| GET | `https://shop.example/api/me` | no answer (made up by a rule) | none | none | none | s2 | 1 |");
    expect(text).toContain("- Before s3: The session was closed and opened again.");
    expect(text).toMatch(/\*\*s3\*\* `see` \S+: looked at the open page\. Failed: the page \\\| did not answer/);
    expect(text).toMatch(/\*\*s2\*\* .*\. Simulated\. \[/);
    expect(text).not.toContain("## Left out");
  });

  it("says what a full record left out, and nothing of what it did not", async () => {
    const e = new SessionEvidence("shop");
    e.add({ tool: "see", url: `${SHOP}/` }, result("/"), seen("/"));
    for (let i = 0; i < LIMITS.requests + 3; i++) e.addRequest({ method: "GET", url: `${SHOP}/api/list-${String.fromCharCode(97 + (i % 26))}${"x".repeat(1 + Math.floor(i / 26))}`, status: 200 }, "s1");
    const { text } = await documentOf(e);
    expect(text).toContain("Not in this export: 3 network calls.");
  });

  it("does not say that an interruption came before a session's first call", async () => {
    const e = new SessionEvidence("shop");
    e.interrupted("It was opened again.");
    e.add({ tool: "see", url: `${SHOP}/` }, result("/"), seen("/"));
    expect((await documentOf(e)).text).not.toContain("It was opened again");
  });

  it("takes a typed secret out of what the page repeats, but not one so short that it is in every text", async () => {
    const e = new SessionEvidence("shop");
    e.typed("blue horse 9", true);
    e.typed("  ", true);
    e.typed("ab", true);
    e.add({ tool: "see", url: `${SHOP}/` }, result("/", { dom: { headings: ["h1: Your word is blue horse 9, about it"], summary: "" } }), seen("/"));
    const { text, folder } = await documentOf(e);
    expect(findSecret("blue horse 9", {}, folder)).toEqual([]);
    expect(text).toMatch(/Your word is \S+, about it/);
  });
});

describe("one action, as the document names it", () => {
  it.each([
    [{ type: "goto", url: `${SHOP}/a?token=abcdefgh12345678` }, /^goto https:\/\/shop\.example\/a\?token=(?!abcdefgh)/],
    [{ type: "goto" }, /^goto $/],
    [{ type: "press", key: "Enter" }, /^press Enter$/],
    [{ type: "press", key: "Enter", selector: "#q" }, /^press Enter in #q$/],
    [{ type: "tab", do: "list" }, /^tab list$/],
    [{ type: "tab", do: "switch", index: 2 }, /^tab switch 2$/],
    [{ type: "wait", ms: 300 }, /^wait 300 ms$/],
    [{ type: "offline" }, /^offline$/],
    [{ type: "offline", offline: false }, /^back online$/],
    [{ type: "fill", selector: "#name", value: "Ann" }, /^fill #name$/],
    [{ type: "click", find: { role: "button", name: "Buy" } }, /^click button "Buy"$/],
    [{ type: "drag", from: "#card", to: { ref: "e4" } }, /^drag #card to \[e4\]$/],
    [{ type: "back" }, /^back$/],
    [null, /^$/],
    ["click", /^$/],
  ])("%j", (step, words) => {
    expect(described(step)).toMatch(words);
  });
});
