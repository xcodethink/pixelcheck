/**
 * What a session's export says of each page, and what it must not hold: the
 * level comes from the record alone, and no value of a call, no password and
 * no token is in the files. The same with Chromium is in
 * tests/integration/evidence-export.test.ts.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RecordedCall } from "../src/core/caller-audit/recorder.js";
import { callAddress, fieldNames, fieldsOfBody, pageAddress } from "../src/core/evidence/addresses.js";
import { coverageOf, type PageCoverage } from "../src/core/evidence/coverage.js";
import { exportEvidence, ExportError } from "../src/core/evidence/export.js";
import { evidenceFor, evidenceOf, forgetEvidence, LIMITS, SessionEvidence, type EvidenceResult, type Observed } from "../src/core/evidence/record.js";
import { filesIn, findSecret, PASSWORD } from "./helpers/find-secret.js";

const SHOP = "https://shop.example";

let work: string;
let home: string;
let project: string;
let shots: number;

beforeEach(() => {
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "evidence-")));
  home = path.join(work, "home");
  project = path.join(work, "project");
  fs.mkdirSync(home);
  fs.mkdirSync(project);
  shots = 0;
  vi.stubEnv("PIXELCHECK_HOME", home);
  vi.spyOn(process, "cwd").mockReturnValue(project);
  forgetEvidence();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(work, { recursive: true, force: true });
});

function shot(): { path: string; sha256: string } {
  const file = path.join(work, `shot-${shots++}.png`);
  const content = `picture ${file}`;
  fs.writeFileSync(file, content);
  return { path: file, sha256: crypto.createHash("sha256").update(content).digest("hex") };
}

/** A call that captured the page at `at`. */
function captured(at: string, over: Partial<EvidenceResult> = {}): EvidenceResult {
  return {
    status: "ok",
    url_final: `${SHOP}${at}`,
    title: `Title of ${at}`,
    duration_ms: 100,
    console: { errors: [] },
    screenshot: shot(),
    dom: { headings: [`h1: ${at}`], summary: `[Headings]\nh1: ${at}` },
    ...over,
  };
}

const observed = (over: Partial<Observed> = {}): Observed => ({ documents: [], links: [], requests: [], signInForm: false, ...over });
/** The tab asked for `at` and got `status`, or was sent on. */
const answer = (at: string, status: number | null = 200, to?: string): Observed["documents"][number] => ({
  url: `${SHOP}${at}`,
  status,
  ...(to !== undefined ? { to: to.startsWith("http") ? to : `${SHOP}${to}` } : {}),
});
const links = (...to: string[]): Observed["links"] => to.map((at) => ({ url: /^[a-z]+:/.test(at) ? at : `${SHOP}${at}`, text: `Go to ${at}` }));

const see = (at?: string): RecordedCall => ({ tool: "see", ...(at !== undefined ? { url: `${SHOP}${at}` } : {}) });

/** A record with one `see` of `at`, which is answered and captured. */
function look(e: SessionEvidence, at: string, over: Partial<Observed> = {}, result: Partial<EvidenceResult> = {}): void {
  e.add(see(at), captured(at, result), observed({ documents: [answer(at)], ...over }));
}

const pagesOf = (e: SessionEvidence): PageCoverage[] => coverageOf(e).pages;
const page = (e: SessionEvidence, at: string): PageCoverage | undefined => pagesOf(e).find((p) => p.address === `${SHOP}${at}`);

/** An `act` whose steps all worked. `led` says which step led where. */
function acted(
  e: SessionEvidence,
  from: string | undefined,
  steps: Array<Record<string, unknown>>,
  led: Record<number, string>,
  final: string,
  over: Partial<Observed> = {},
): void {
  e.add(
    { tool: "act", ...(from !== undefined ? { url: `${SHOP}${from}` } : {}), steps },
    captured(final, {
      steps: steps.map((s, i) => ({ type: String(s.type), status: "ok", ...(led[i] !== undefined ? { navigated_to: `${SHOP}${led[i]}` } : {}) })),
    }),
    observed({ documents: from === undefined ? [] : [answer(from)], ...over }),
  );
}

describe("how far each page was covered", () => {
  it("a page only seen as a link is found, says where, and is not covered", () => {
    const e = new SessionEvidence("shop");
    look(e, "/", { links: links("/", "/billing", "/reports#top") });
    expect(page(e, "/")).toMatchObject({ level: "seen", steps: ["s1"] });
    expect(page(e, "/")).not.toHaveProperty("not_covered");
    expect(page(e, "/billing")).toMatchObject({
      level: "found",
      found_on: { page: `${SHOP}/`, text: "Go to /billing", step: "s1" },
      not_covered: { reason: "not_reached" },
      pictures: [],
    });
    expect(page(e, "/reports")).toMatchObject({ level: "found" });
  });

  it("a page that did not open is tried, with the reason", () => {
    const e = new SessionEvidence("shop");
    look(e, "/", { links: links("/gone", "/down", "/private", "/robots") });
    e.add(see("/gone"), captured("/gone"), observed({ documents: [answer("/gone", 404)] }));
    e.add(see("/down"), captured("/down", { status: "error", error: "The site did not answer", screenshot: null, dom: null }), observed({ documents: [answer("/down", null)] }));
    e.add(see("/private"), captured("/login"), observed({ documents: [answer("/private", 302, "/login"), answer("/login")], signInForm: true }));
    e.add(see("/robots"), captured("/robots", { page_problem: { kind: "captcha", evidence: ["a CAPTCHA"] } }), observed({ documents: [answer("/robots", 403)] }));

    expect(page(e, "/gone")).toMatchObject({ level: "tried", not_covered: { reason: "failed", detail: "HTTP 404" } });
    expect(page(e, "/down")).toMatchObject({ level: "tried", not_covered: { reason: "failed", detail: "The site did not answer" } });
    expect(page(e, "/private")).toMatchObject({ level: "tried", not_covered: { reason: "needs_sign_in", detail: `it led to ${SHOP}/login` } });
    expect(page(e, "/robots")).toMatchObject({ level: "tried", not_covered: { reason: "blocked", detail: "a CAPTCHA" } });
    // The page to sign in on was seen itself.
    expect(page(e, "/login")).toMatchObject({ level: "seen", sign_in_form: true });
  });

  it("knows a page that needs a sign-in by HTTP 401, by a script that leads away, and by an address on another site", () => {
    const e = new SessionEvidence("shop");
    e.add(see("/api-docs"), captured("/api-docs"), observed({ documents: [answer("/api-docs", 401)] }));
    e.add(see("/account"), captured("/welcome"), observed({ documents: [answer("/account")], signInForm: true }));
    e.add(see("/team"), captured("/", { url_final: "https://id.example/signin?x=1" }), observed({ documents: [answer("/team", 302, "https://id.example/signin?x=1")] }));
    // The same in a step, once from another page and once from the page it leads to.
    acted(e, "/", [{ type: "goto", url: `${SHOP}/orders` }, { type: "goto", url: `${SHOP}/profile` }], { 0: "/login" }, "/login", { documents: [answer("/"), answer("/orders"), answer("/profile")] });
    for (const at of ["/api-docs", "/account", "/team", "/orders", "/profile"]) {
      expect(page(e, at), at).toMatchObject({ level: "tried", not_covered: { reason: "needs_sign_in" } });
    }
  });

  it("a page passed on the way, or read without a picture or a summary, is tried and not seen", () => {
    const e = new SessionEvidence("shop");
    acted(e, "/a", [{ type: "goto", url: `${SHOP}/b` }, { type: "click", selector: "#next" }], { 0: "/b", 1: "/c" }, "/c", {
      documents: [answer("/a"), answer("/b"), answer("/c")],
    });
    expect(page(e, "/a")).toMatchObject({ level: "tried", not_covered: { reason: "not_captured" } });
    expect(page(e, "/b")).toMatchObject({ level: "tried", not_covered: { reason: "not_captured" } });
    expect(page(e, "/c")!.level).toBe("seen");

    look(e, "/no-summary", {}, { dom: null });
    look(e, "/no-picture", {}, { screenshot: null });
    look(e, "/close-up", {}, { zoom: { region: {} } });
    look(e, "/empty", {}, { page_problem: { kind: "blank", evidence: ["nothing on it"] } });
    look(e, "/gone", {}, { page_problem: { kind: "not_loaded", evidence: ["the browser is offline as asked."] } });
    for (const at of ["/no-summary", "/no-picture", "/close-up", "/empty", "/gone"]) expect(page(e, at), at).toMatchObject({ level: "tried" });
    expect(page(e, "/gone")!.not_covered).toEqual({ reason: "failed", detail: "the page did not load" });
  });

  it("is checked only when something was done on a page that was seen, and a wait_for showed the result", () => {
    const e = new SessionEvidence("shop");
    const buy = { type: "click", selector: "#buy" };
    const done = { type: "wait_for", selector: ".thanks" };
    acted(e, "/cart", [buy], {}, "/cart");
    expect(page(e, "/cart")!.level).toBe("seen");
    acted(e, "/hover", [{ type: "hover", selector: "#menu" }, done], {}, "/hover");
    expect(page(e, "/hover")!.level).toBe("seen");
    // What was waited for is on another page than the one it was done on.
    acted(e, "/left", [buy, { type: "goto", url: `${SHOP}/left-to` }, done], { 1: "/left-to" }, "/left-to");
    look(e, "/left");
    expect(page(e, "/left")!.level).toBe("seen");

    // This call opens no page: it goes on where the last one ended.
    acted(e, undefined, [{ type: "fill", selector: "#n", value: "2" }, buy, done], { 1: "/thanks" }, "/thanks");
    expect(page(e, "/left")).toMatchObject({ level: "checked", operated: [{ step: "s3" }, { step: "s5", did: ["fill #n", "click #buy"], confirmed_by: "wait_for .thanks" }] });
    expect(page(e, "/thanks")!.level).toBe("seen");

    acted(e, "/never-seen", [buy, done], { 0: "/thanks" }, "/thanks", { documents: [answer("/never-seen"), answer("/thanks")] });
    expect(page(e, "/never-seen")).toMatchObject({ level: "tried", not_covered: { reason: "not_captured" } });
  });

  it("does not take the answer to a form for what is at its address", () => {
    const e = new SessionEvidence("shop");
    look(e, "/admin", { documents: [answer("/admin", 302, "/login"), answer("/login")], signInForm: true }, { url_final: `${SHOP}/login` });
    const steps = [{ type: "fill", selector: "#pw", value: "x" }, { type: "click", selector: "#go" }, { type: "wait_for", selector: "#hello" }];
    acted(e, "/login", steps, { 1: "/account" }, "/account", { documents: [answer("/login"), { ...answer("/login", 303, "/account"), sent: true }, answer("/account")] });
    expect(pagesOf(e).map((p) => [p.address.slice(SHOP.length), p.level])).toEqual([["/admin", "tried"], ["/login", "checked"], ["/account", "seen"]]);
  });

  it("does not count a step that failed, or a wait_for that did", () => {
    const e = new SessionEvidence("shop");
    const steps = [{ type: "click", selector: "#buy" }, { type: "wait_for", selector: ".thanks" }];
    for (const failed of [0, 1]) {
      e.add(
        { tool: "act", url: `${SHOP}/cart`, steps },
        captured("/cart", { status: "error", error: "step failed", steps: steps.map((s, i) => ({ type: s.type, status: i === failed ? "error" : "ok" })) }),
        observed({ documents: [answer("/cart")] }),
      );
    }
    expect(page(e, "/cart")!.level).toBe("seen");
  });

  it("follows the tab a step switched to", () => {
    const e = new SessionEvidence("shop");
    const steps = [{ type: "click", selector: "#t" }, { type: "tab", do: "switch", index: 1 }, { type: "click", selector: "#ok" }, { type: "wait_for", selector: "#done" }];
    e.add(
      { tool: "act", url: `${SHOP}/a`, steps },
      captured("/b", {
        steps: steps.map((s) => ({
          type: s.type,
          status: "ok",
          ...(s.type === "tab" ? { output: { tabs: [{ url: `${SHOP}/a` }, { url: `${SHOP}/b`, current: true }] } } : {}),
        })),
      }),
      observed({ documents: [answer("/a"), answer("/b")] }),
    );
    expect(page(e, "/b")!.level).toBe("checked");
    expect(page(e, "/a")).toMatchObject({ level: "tried" });
  });

  it("an address that only leads on is named with the page it leads to", () => {
    const e = new SessionEvidence("shop");
    look(e, "/", { links: links("/home") });
    e.add(see("/home"), captured("/en/home"), observed({ documents: [answer("/home", 301, "/en/home"), answer("/en/home")] }));
    expect(page(e, "/home")).toBeUndefined();
    expect(page(e, "/en/home")).toMatchObject({ level: "seen", also_at: [`${SHOP}/home`] });
  });

  it("takes the best of several looks, and remembers that a page answered with an error", () => {
    const e = new SessionEvidence("shop");
    e.add(see("/x"), captured("/x"), observed({ documents: [answer("/x", 500)] }));
    // The same page, looked at again without opening it.
    e.add(see(), captured("/x"), observed());
    expect(page(e, "/x")).toMatchObject({ level: "tried", not_covered: { detail: "HTTP 500" } });
    look(e, "/x");
    expect(page(e, "/x")!.level).toBe("seen");
  });

  it("says when answers of the site were made up, or the browser was offline", () => {
    const e = new SessionEvidence("shop");
    look(e, "/", {}, { mocks: { active: ["**/api"] } });
    look(e, "/real");
    look(e, "/off", {}, { offline: true });
    expect(pagesOf(e).map((p) => p.simulated ?? false)).toEqual([true, false, true]);
    look(e, "/");
    expect(page(e, "/")).not.toHaveProperty("simulated");
  });

  it("lists other sites by name only, and counts a page there when it was opened", () => {
    const e = new SessionEvidence("shop", { sites: ["shop.example", "*.shop.example"] });
    look(e, "/", { links: links("/a", "https://help.shop.example/faq", "https://social.example/u/ana", "https://social.example/u/ben", "mailto:ana@shop.example") });
    const { pages, other_sites } = coverageOf(e);
    expect(pages.map((p) => p.address)).toEqual([`${SHOP}/`, `${SHOP}/a`, "https://help.shop.example/faq"]);
    expect(other_sites).toEqual([{ site: "social.example", links: 2 }]);
  });

  it("does not call a page seen whose picture is gone or was changed", async () => {
    const e = new SessionEvidence("shop");
    const results = ["/kept", "/gone", "/changed"].map((at) => {
      const result = captured(at);
      e.add(see(at), result, observed({ documents: [answer(at)] }));
      return result;
    });
    fs.rmSync(results[1]!.screenshot!.path);
    fs.writeFileSync(results[2]!.screenshot!.path, "another picture");
    const { folder } = await exportEvidence(e);
    const { pages } = JSON.parse(fs.readFileSync(path.join(folder, "evidence.json"), "utf8"));
    expect(pages.map((p: { level: string }) => p.level)).toEqual(["seen", "tried", "tried"]);
    expect(pages[1].not_covered).toMatchObject({ reason: "not_captured", detail: expect.stringContaining("no longer") });
    expect(filesIn(folder).filter((f) => f.endsWith(".png"))).toHaveLength(1);
  });
});

describe("addresses and field names", () => {
  it("a page's address has no secret and no place on the page, but keeps a route", () => {
    expect(pageAddress(`${SHOP}/a?token=abc123secret&tab=2#part`)).toBe(`${SHOP}/a?token=[redacted]&tab=2`);
    expect(pageAddress(`${SHOP}/#/orders`)).toBe(`${SHOP}/#/orders`);
    expect(pageAddress(`${SHOP}/#!/orders`)).toBe(`${SHOP}/#!/orders`);
    for (const none of ["about:blank", "mailto:a@b.example", "javascript:void 0", "chrome-error://chromewebdata/", "not an address"]) {
      expect(pageAddress(none), none).toBeUndefined();
    }
  });

  it("a call's address has none of its values", () => {
    const at = (p: string, typed: string[] = []) => callAddress(`${SHOP}${p}`, new Set(typed));
    expect(at("/api/v2/orders/12345/items?q=red+shoes")).toBe(`${SHOP}/api/v2/orders/{id}/items`);
    expect(at("/api/users/3f2b8c1e-1d2f-4a5b-8c9d-0e1f2a3b4c5d")).toBe(`${SHOP}/api/users/{id}`);
    expect(at("/api/users/ana%40shop.example/INV-2024-001")).toBe(`${SHOP}/api/users/{id}/{id}`);
    expect(at("/reset/abcdef1234567890abcdef")).toBe(`${SHOP}/reset/{id}`);
    expect(at("/oauth2/s3/graphql.json")).toBe(`${SHOP}/oauth2/s3/graphql.json`);
    // What was typed into the page is a value wherever it stands.
    expect(at("/api/available/Wanda", ["wanda"])).toBe(`${SHOP}/api/available/{id}`);
  });

  it("field names are those of the call, two levels deep, and not data that stands where a name does", () => {
    expect(fieldNames({ id: 1, user: { email: "a@b.example", plan: { tier: 1 } }, items: [{ sku: 1 }, { price: 2 }] })).toEqual({
      names: ["id", "items[].price", "items[].sku", "user.email", "user.plan"],
      left_out: 0,
    });
    expect(fieldNames([{ id: 1 }])).toEqual({ names: ["[].id"], left_out: 0 });
    expect(fieldNames({ "ana@shop.example": 1, "user 12": 2, "10482": 3, k3j9f8a7d6s5h4g3f2: 4, name: 5 })).toEqual({ names: ["name"], left_out: 4 });
    const words = Array.from({ length: 80 }, (_, i) => `person${"abcdefghij"[i % 10]}${"klmnopqr"[Math.floor(i / 10)]}`);
    expect(fieldNames({ people: Object.fromEntries(words.map((w) => [w, { total: 1 }])) })).toEqual({ names: ["people", "people.*"], left_out: 80 });
    expect(fieldNames("text")).toEqual({ names: [], left_out: 0 });
  });

  it("reads the names out of a body in JSON, in a form and in a form with files", () => {
    expect(fieldsOfBody('{"email":"a@b.example","password":"x"}', "application/json").names).toEqual(["email", "password"]);
    expect(fieldsOfBody("email=a%40b.example&pw=x", "application/x-www-form-urlencoded; charset=UTF-8").names).toEqual(["email", "pw"]);
    const multipart = '--b\r\nContent-Disposition: form-data; name="photo"; filename="ana.png"\r\n\r\nname="not a field"\r\n--b--';
    expect(fieldsOfBody(multipart, "multipart/form-data; boundary=b").names).toEqual(["photo"]);
    expect(fieldsOfBody("hello", "text/plain")).toEqual({ names: [], left_out: 0 });
    expect(fieldsOfBody("{broken", "application/json")).toEqual({ names: [], left_out: 0 });
  });
});

describe("the record of a session", () => {
  const lease = (over: object = {}) => ({ session: "shop", opened: false, notices: [], settings: {}, ...over }) as unknown as Parameters<typeof evidenceFor>[0];
  const ended = (code: string) => ({ opened: true, notices: [{ code, text: "The browser had crashed." }] });

  it("goes on after a browser that ended by itself, and says so; a session its caller closed begins a new one", () => {
    const first = evidenceFor(lease({ opened: true }));
    look(first, "/");
    expect(evidenceFor(lease())).toBe(first);
    expect(evidenceFor(lease(ended("session_lost")))).toBe(first);
    expect(first.interruptions).toEqual(["Before s2: The browser had crashed."]);
    const second = evidenceFor(lease({ opened: true }));
    expect(second).not.toBe(first);
    expect(evidenceOf("shop")).toBe(second);
  });

  it("is kept for the sessions used last", () => {
    for (let i = 0; i < LIMITS.sessions + 2; i++) {
      look(evidenceFor(lease({ session: `s-${i}`, opened: true })), "/");
      evidenceFor(lease({ session: "s-0" }));
    }
    expect(evidenceOf("s-0")).toBeDefined();
    expect(evidenceOf("s-1")).toBeUndefined();
    expect(evidenceOf(`s-${LIMITS.sessions + 1}`)).toBeDefined();
  });

  it("has limits, and counts what it left out", () => {
    const e = new SessionEvidence("shop");
    for (let i = 0; i < LIMITS.steps + 3; i++) e.add({ tool: "see" }, captured("/", { screenshot: null }), observed());
    expect(e.steps).toHaveLength(LIMITS.steps);
    e.addLinks(Array.from({ length: LIMITS.links + 5 }, (_, i) => ({ url: `${SHOP}/p/${i}`, text: "" })), `${SHOP}/`, "s1");
    const word = (i: number): string => [...String(i)].map((d) => "abcdefghij"[Number(d)]).join("");
    for (let i = 0; i < LIMITS.requests + 7; i++) e.addRequest({ method: "GET", url: `${SHOP}/api/${word(i)}`, status: 200 }, "s1");
    expect(e.links.size).toBe(LIMITS.links);
    expect(e.requests.size).toBe(LIMITS.requests);
    expect(e.left_out).toEqual({ steps: 3, links: 5, requests: 7 });
  });

  it("puts calls to the same place together, with the names of all of them", () => {
    const e = new SessionEvidence("shop");
    const call = (over: object) => ({ method: "POST", url: `${SHOP}/api/orders/1?draft=1`, status: 201, ...over });
    e.addRequest(call({ sends: { names: ["sku"], left_out: 0 } }), "s1");
    e.addRequest(call({ url: `${SHOP}/api/orders/2`, sends: { names: ["note", "sku"], left_out: 1 }, returns: { names: ["id"], left_out: 0 } }), "s2");
    e.addRequest(call({ status: 500 }), "s2");
    const address = `${SHOP}/api/orders/{id}`;
    expect([...e.requests.values()]).toEqual([
      { method: "POST", address, status: 201, query: ["draft"], sends: ["note", "sku"], returns: ["id"], names_left_out: 1, first_seen: "s1", times: 2 },
      { method: "POST", address, status: 500, query: ["draft"], sends: [], returns: [], names_left_out: 0, first_seen: "s2", times: 1 },
    ]);
  });
});

describe("the exported folder", () => {
  /** A session that signed in with a password, saw a token, and left a page out. */
  function walked(): SessionEvidence {
    const e = new SessionEvidence("shop");
    e.typed(PASSWORD, true);
    e.typed("ana", false);
    e.add(
      {
        tool: "act",
        url: `${SHOP}/login?token=abc123secret`,
        steps: [
          { type: "fill", selector: "#pw", value: PASSWORD },
          { type: "click", selector: "#go" },
          { type: "wait_for", selector: "#hello" },
        ],
      },
      captured("/account", {
        title: `Hello ${PASSWORD}`,
        url_final: `${SHOP}/account?who=${encodeURIComponent(PASSWORD)}`,
        dom: {
          headings: [`h1: ${PASSWORD} # [x](javascript:alert(1)) | <script>`],
          summary: `[Interactive Elements] (2)\n<input#e> "Mail" value="ana@shop.example"\n<a href="${SHOP}/billing"> "Bills"`,
        },
        steps: [
          { type: "fill", status: "ok" },
          { type: "click", status: "ok", navigated_to: `${SHOP}/account` },
          { type: "wait_for", status: "ok" },
        ],
      }),
      observed({
        documents: [answer("/login?token=abc123secret"), answer("/account")],
        links: links("/billing", "/reports?token=abc123secret"),
        requests: [
          { method: "POST", url: `${SHOP}/api/login/ana`, status: 200, sends: { names: ["password", "user"], left_out: 0 }, returns: { names: ["token"], left_out: 0 } },
          { method: "GET", url: `${SHOP}/api/me?key=abc123secret`, status: 401 },
        ],
      }),
    );
    look(e, "/account");
    return e;
  }

  it("holds the pages, their pictures, the actions and the calls, each with the step it came from", async () => {
    const done = await exportEvidence(walked());
    expect(path.dirname(done.folder)).toBe(path.join(home, "exports"));
    expect(path.basename(done.folder)).toMatch(/^shop-\d{4}-/);
    expect(filesIn(done.folder).map((f) => path.relative(done.folder, f).split(path.sep).join("/")).sort()).toEqual([
      "document-template.md",
      "evidence.json",
      "evidence.md",
      "screenshots/s1.png",
      "screenshots/s2.png",
    ]);
    expect(done).toMatchObject({ session: "shop", steps: 2, screenshots: 2, network_calls: 2, pages: { checked: 0, seen: 2, tried: 1, found: 2 } });
    const data = JSON.parse(fs.readFileSync(path.join(done.folder, "evidence.json"), "utf8"));
    for (const p of data.pages.filter((x: { level: string }) => ["seen", "checked"].includes(x.level))) {
      expect(p.screenshots.length).toBeGreaterThan(0);
      for (const file of p.screenshots) expect(fs.statSync(path.join(done.folder, file)).size).toBeGreaterThan(0);
      expect(p.steps.length).toBeGreaterThan(0);
    }
    expect(data.not_covered.map((p: { reason: string }) => p.reason).sort()).toEqual(["not_captured", "not_reached", "not_reached"]);
    expect(data.actions[0]).toMatchObject({ id: "s1", tool: "act", did: [expect.stringMatching(/^open /), "fill #pw", "click #go", "wait_for #hello"], screenshots: ["screenshots/s1.png"] });
    expect(data.network_calls).toContainEqual(
      expect.objectContaining({ method: "POST", address: `${SHOP}/api/login/{id}`, status: 200, sends: ["password", "user"], returns: ["token"], first_seen: "s1" }),
    );
    const text = fs.readFileSync(path.join(done.folder, "evidence.md"), "utf8");
    for (const part of ["## Pages", "## Not covered", "## Network calls", "## What was done", "personal data", "screenshots/s1.png"]) expect(text).toContain(part);
    expect(fs.readFileSync(path.join(done.folder, "document-template.md"), "utf8")).toContain("## Not covered");
  });

  it("has no password, token or typed value in any file", async () => {
    const e = walked();
    e.addRequest({ method: "PUT", url: `${SHOP}/api/${encodeURIComponent(PASSWORD)}`, status: 200, sends: { names: [PASSWORD], left_out: 0 } }, "s2");
    const { folder } = await exportEvidence(e);
    expect(findSecret(PASSWORD, {}, folder)).toEqual([]);
    expect(findSecret("abc123secret", {}, folder)).toEqual([]);
    expect(findSecret("ana@shop.example", {}, folder)).toEqual([]);
  });

  it("has no token of an address where the page repeats it in its text", async () => {
    const reset = "blue-river-81-lamp";
    const e = new SessionEvidence("shop");
    const shown = { dom: { headings: [`h1: Your code is ${reset}`], summary: "" } };
    look(e, "/reset", { documents: [answer(`/reset?token=${reset}`)] }, shown);
    const { folder } = await exportEvidence(e);
    expect(findSecret(reset, {}, folder)).toEqual([]);
  });

  it("does not let a page's words become part of the document", async () => {
    const { folder } = await exportEvidence(walked());
    const text = fs.readFileSync(path.join(folder, "evidence.md"), "utf8");
    expect(text).toContain("javascript");
    expect(text).not.toMatch(/(?<!\\)\[x(?<!\\)\]\(javascript/);
    expect(text).not.toContain("<script>");
  });

  it("goes to a new folder of the project when the caller names one", async () => {
    const done = await exportEvidence(walked(), "docs/walk");
    expect(done.folder).toBe(path.join(project, "docs", "walk"));
    expect(fs.existsSync(path.join(done.folder, "evidence.json"))).toBe(true);
    expect(fs.readdirSync(path.join(project, "docs"))).toEqual(["walk"]);
  });

  it("replaces nothing and goes nowhere else", async () => {
    fs.mkdirSync(path.join(project, "docs"));
    fs.writeFileSync(path.join(project, "docs", "file"), "mine");
    fs.mkdirSync(path.join(work, "outside"));
    fs.symlinkSync(path.join(work, "outside"), path.join(project, "link"), "junction");
    const e = walked();
    const before = filesIn(work);
    for (const [folder, why] of [
      ["docs", "already there"],
      ["docs/file", "already there"],
      ["docs/file/below", "is a file"],
      ["../outside/x", "not in"],
      [path.join(work, "outside", "x"), "not in"],
      ["link", "already there"],
      ["link/x", "not in"],
      [".", "not in"],
      ["", "not in"],
      [".git/walk", "not a place"],
      ["node_modules/walk", "not a place"],
      ["a\nb", "control characters"],
    ] as const) {
      const refused = await exportEvidence(e, folder).then(() => undefined, (err: unknown) => err);
      expect(refused, folder).toBeInstanceOf(ExportError);
      expect((refused as Error).message, folder).toContain(why);
    }
    expect(filesIn(work)).toEqual(before);
    expect(fs.readFileSync(path.join(project, "docs", "file"), "utf8")).toBe("mine");
  });

  it("needs a project to write into one, and a session that did something", async () => {
    vi.mocked(process.cwd).mockReturnValue(os.homedir());
    await expect(exportEvidence(walked(), "walk")).rejects.toThrow("not in a project");
    await expect(exportEvidence(new SessionEvidence("empty"))).rejects.toThrow("nothing to export");
  });

  it("leaves nothing half written when it fails", async () => {
    const write = fs.promises.writeFile;
    vi.spyOn(fs.promises, "writeFile").mockImplementation(async (file, ...rest) => {
      if (String(file).endsWith("evidence.md")) throw new Error("the disk is full");
      return (write as (...args: unknown[]) => Promise<void>)(file, ...rest);
    });
    await expect(exportEvidence(walked(), "walk")).rejects.toThrow("the disk is full");
    expect(fs.readdirSync(project)).toEqual([]);
  });
});
