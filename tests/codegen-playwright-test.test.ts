/**
 * The code of a saved test: every step is in it, every value arrives as it
 * was given, and no secret is.
 */
import { describe, expect, it } from "vitest";

import { NotWritableError, playwrightTest, type RecordedRun, type StepFacts } from "../src/core/codegen/playwright-test.js";
import type { SelectorStep } from "../src/core/primitives/act.js";
import { runGenerated, syntaxErrors } from "./helpers/run-generated-test.js";

const plainField = { sensitive: false, names: [] };
const secretField = { sensitive: true, names: ["password"] };

function facts(over: Partial<StepFacts> = {}): StepFacts {
  return { matched: [1, 1], field: plainField, tab: 0, opened: [], next: 0, ...over };
}

function recorded(steps: SelectorStep[], over: Partial<RecordedRun> = {}, seen: Array<Partial<StepFacts>> = []): RecordedRun {
  return {
    name: "it works",
    url: "http://localhost:3000/login",
    steps,
    facts: steps.map((_, i) => facts(seen[i])),
    rules: [],
    project: "/project",
    projectSecrets: [],
    end: { url: "http://localhost:3000/dashboard", headings: [{ name: "Dashboard" }] },
    durationMs: 1_000,
    ...over,
  };
}

const write = (...args: Parameters<typeof recorded>) => playwrightTest(recorded(...args));
/** What the code does, without the two checks at the end. */
async function calls(...args: Parameters<typeof recorded>): Promise<string[]> {
  const { code } = write(...args);
  expect(syntaxErrors(code)).toEqual([]);
  const run = await runGenerated(code, new Proxy({}, { get: (_t, name) => `$${String(name)}` }));
  return run.calls.slice(0, -2);
}

describe("the test as a whole", () => {
  it("reads like one a person would write", () => {
    const { code, env, fixme } = write(
      [
        { type: "fill", selector: "#email", value: "qa@example.com" },
        { type: "fill", selector: "#password", value: "hunter2-secret" },
        { type: "click", selector: "#submit" },
      ],
      { name: "sign in" },
      [{}, { field: secretField }, {}],
    );
    expect(code).toBe(`import { test, expect } from "@playwright/test";

// Set before running: TEST_PASSWORD
test("sign in", async ({ page }) => {
  await page.goto("http://localhost:3000/login");
  await page.locator("#email").fill("qa@example.com");
  await page.locator("#password").fill(process.env.TEST_PASSWORD ?? "");
  await page.locator("#submit").click();
  await expect(page).toHaveURL(/\\/dashboard$/);
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
});
`);
    expect(env).toEqual([{ name: "TEST_PASSWORD", value: 'what steps[1] types into "#password"' }]);
    expect(fixme).toEqual([]);
  });

  it("empties a password field without asking for the password", () => {
    const { code, env } = write([{ type: "fill", selector: "#password", value: "" }], {}, [{ field: secretField }]);
    expect(code).toContain('page.locator("#password").fill("");');
    expect(env).toEqual([]);
  });

  it("starts at the first goto when the page was open before", async () => {
    const run = await runGenerated(write([{ type: "goto", url: "http://localhost:3000/a" }], { url: undefined }).code);
    expect(run.calls[0]).toBe('page.goto("http://localhost:3000/a")');
  });

  it("sets what was not the default, and more time for a long run", async () => {
    const run = await runGenerated(
      write([], { settings: { viewport: { width: 390, height: 844 }, locale: "vi-VN", timezoneId: "Asia/Ho_Chi_Minh", userAgent: "UA" }, durationMs: 40_000 }).code,
    );
    expect(run.use).toEqual({ viewport: { width: 390, height: 844 }, locale: "vi-VN", timezoneId: "Asia/Ho_Chi_Minh", userAgent: "UA" });
    expect(run.calls[0]).toBe("test.setTimeout(90000)");
    expect((await runGenerated(write([]).code)).use).toEqual({});
  });
});

describe("a password of the user's store", () => {
  const steps: SelectorStep[] = [
    { type: "fill_secret", selector: "#user", secret: "shop-staging", field: "username" },
    { type: "fill_secret", selector: "#pass", secret: "shop-staging", field: "password" },
    { type: "click", selector: "#submit" },
  ];
  const typed = [{ field: { sensitive: true, names: ["user"] }, typed: "qa@example.com" }, { field: secretField, typed: "correct-horse" }];

  it("is a variable, without the value or the name it has in the store", async () => {
    const { code, env } = write(steps, {}, typed);
    expect(await calls(steps, {}, typed)).toEqual([
      'page.goto("http://localhost:3000/login")',
      `page.locator("#user").fill("$${env[0]!.name}")`,
      `page.locator("#pass").fill("$${env[1]!.name}")`,
      'page.locator("#submit").click()',
    ]);
    const said = `${code}\n${JSON.stringify(env)}`;
    for (const word of ["shop-staging", "qa@example.com", "correct-horse"]) expect(said).not.toContain(word);
  });

  it("is masked in the test's own screenshots", () => {
    const { code } = write([...steps, { type: "screenshot" }], {}, typed);
    expect(code).toContain('page.screenshot({ fullPage: true, mask: [page.locator("#user"), page.locator("#pass")] })');
  });

  it("is found where the page put it, and in a step before it, and the test is not written when no variable can stand for it", () => {
    const { code } = write(steps, { end: { url: "http://localhost:3000/hello?u=correct-horse", headings: [{ name: "Hello qa@example.com" }] } }, typed);
    expect(code).not.toMatch(/correct-horse|qa@example\.com/);
    const early: SelectorStep = { type: "fill", selector: "#search", value: "correct-horse" };
    expect(write([early, ...steps], {}, [{}, ...typed]).code).not.toContain("correct-horse");
    expect(() => write([...steps, { type: "click", selector: "text=correct-horse" }], {}, typed)).toThrow(NotWritableError);
  });
});

/** Every kind of step, and the call it becomes. */
const STEPS: Array<[string, SelectorStep, string[], Partial<StepFacts>?]> = [
  ["goto", { type: "goto", url: "http://localhost:3000/a?b=c" }, ['page.goto("http://localhost:3000/a?b=c")']],
  ["goto with a wait", { type: "goto", url: "http://x.test/", wait_for: "networkidle", timeout_ms: 5 }, ['page.goto("http://x.test/", {waitUntil: "networkidle", timeout: 5})']],
  ["goto with a selector", { type: "goto", url: "http://x.test/", wait_for: { type: "selector", selector: "#a" } }, ['page.goto("http://x.test/")', 'page.locator("#a").first().waitFor()']],
  ["click", { type: "click", selector: "#a", timeout_ms: 5 }, ['page.locator("#a").click({timeout: 5})']],
  ["fill", { type: "fill", selector: "#a", value: "x" }, ['page.locator("#a").fill("x")']],
  ["press", { type: "press", selector: "#a", key: "Enter" }, ['page.locator("#a").press("Enter")']],
  ["press on the page", { type: "press", key: "Escape" }, ['page.keyboard.press("Escape")']],
  ["hover", { type: "hover", selector: "#a" }, ['page.locator("#a").hover()']],
  ["select by label", { type: "select", selector: "#a", label: "Blue" }, ['page.locator("#a").selectOption({label: "Blue"})']],
  ["select several", { type: "select", selector: "#a", value: ["b", "c"] }, ['page.locator("#a").selectOption([{value: "b"}, {value: "c"}])']],
  ["select by place", { type: "select", selector: "#a", index: 0 }, ['page.locator("#a").selectOption({index: 0})']],
  ["upload", { type: "upload", selector: "#a", files: ["fixtures/a.png"] }, ['page.locator("#a").setInputFiles("fixtures/a.png")']],
  ["upload several", { type: "upload", selector: "#a", files: ["a.png", "/project/b.png"] }, ['page.locator("#a").setInputFiles(["a.png", "b.png"])']],
  ["upload through a button", { type: "upload", selector: "#a", files: ["a.png"] }, ['page.waitForEvent("filechooser")', 'page.locator("#a").click()', '<filechooser>.setFiles("a.png")'], { chooser: true }],
  ["drag", { type: "drag", from: "#a", to: "#b" }, ['page.locator("#a").dragTo(page.locator("#b"), {steps: 10})']],
  ["back", { type: "back" }, ["page.goBack()"]],
  ["offline", { type: "offline" }, ["context.setOffline(true)"]],
  ["online", { type: "offline", offline: false }, ["context.setOffline(false)"]],
  ["wait", { type: "wait", ms: 50 }, ["page.waitForTimeout(50)"]],
  ["wait_for", { type: "wait_for", selector: "#a" }, ['page.locator("#a").waitFor()']],
  ["wait_for hidden", { type: "wait_for", selector: "#a", state: "hidden", timeout_ms: 5 }, ['page.locator("#a").waitFor({state: "hidden", timeout: 5})']],
  ["scroll to the end", { type: "scroll", to_bottom: true }, ["page.evaluate(fn)"]],
  ["scroll to an element", { type: "scroll", selector: "#a" }, ['page.locator("#a").scrollIntoViewIfNeeded()']],
  ["scroll by", { type: "scroll", delta_y: -40 }, ["page.evaluate(fn)"]],
  ["screenshot", { type: "screenshot", label: "after", full_page: false }, ["page.screenshot()", 'test.info().attach("after", {body: page.screenshot(), contentType: "image/png"})']],
];

describe("each step", () => {
  it.each(STEPS)("%s", async (_name, step, expected, seen) => {
    expect((await calls([step], {}, [seen ?? {}])).slice(1)).toEqual(expected);
  });

  it("uses the first of several elements, and says so", () => {
    const { code } = write([{ type: "click", selector: ".row" }, { type: "press", selector: ".x", key: "Enter" }], {}, [{ matched: [3] }, { matched: undefined }]);
    expect(code).toContain('  // ".row" matched 3 elements; the first one is used, as in the run this test was made from.\n  await page.locator(".row").first().click();');
    expect(code).toContain('  await page.locator(".x").first().press("Enter");');
  });

  it.each([
    ["act", { type: "act", instruction: "Click the big button" }],
    ["note", { type: "note", goal: "Is it green?" }],
  ] as Array<[string, SelectorStep]>)("a %s step makes the test one that is not run", async (kind, step) => {
    const { code, fixme } = write([step, { type: "click", selector: "#a" }]);
    const run = await runGenerated(code);
    expect(run.declared).toBe("fixme");
    expect(run.calls[1]).toBe('page.locator("#a").click()');
    expect(code).toMatch(kind === "act" ? /\/\/ .*"Click the big button"/ : /\/\/ .*"Is it green\?"/);
    expect(fixme).toEqual([expect.stringContaining("steps[0]")]);
  });

  it("leaves words that may hold a secret out of the comment", () => {
    const { code } = write([{ type: "act", instruction: "Log in with the password hunter3" }]);
    expect(code).not.toContain("hunter3");
    expect(code).toContain("// ");
  });
});

describe("dialogs", () => {
  const accept: SelectorStep = { type: "click", selector: "#delete", on_dialog: "accept" };
  const asked = (type: string, message = "Sure?") => ({ type, message, answer: "accepted" as const });

  it("answers the one that opened during its step only", async () => {
    expect((await calls([accept], {}, [{ dialogs: [asked("confirm")] }])).slice(1)).toEqual(['page.once("dialog", fn)', 'page.locator("#delete").click()']);
    const { code } = write([accept, { ...accept, on_dialog: "dismiss" }], {}, [{ dialogs: [asked("confirm")] }, { dialogs: [asked("confirm")] }]);
    expect(code).toContain('page.once("dialog", (dialog) => dialog.accept());');
    expect(code).toContain('page.once("dialog", (dialog) => dialog.dismiss());');
  });

  it("enters the text, or the page's own when none was given", () => {
    const prompt = { dialogs: [asked("prompt", "Your name?")] };
    expect(write([{ ...accept, prompt_text: 'O"Neil' }], {}, [prompt]).code).toContain('dialog.accept("O\\"Neil")');
    expect(write([accept], {}, [prompt]).code).toContain("dialog.accept(dialog.defaultValue())");
  });

  it("keeps a secret a prompt asks for out", () => {
    const { code, env } = write([{ ...accept, prompt_text: "tr0ub4dor" }], {}, [{ dialogs: [asked("prompt", "Your password?")] }]);
    expect(code).not.toContain("tr0ub4dor");
    expect(env).toHaveLength(1);
  });

  it("answers each of several, and stops with the step", async () => {
    expect((await calls([accept, accept], {}, [{ dialogs: [asked("confirm"), asked("alert")] }, { dialogs: [asked("confirm"), asked("alert")] }])).slice(1)).toEqual([
      'page.on("dialog", fn)',
      'page.locator("#delete").click()',
      'page.off("dialog", fn)',
      'page.on("dialog", fn)',
      'page.locator("#delete").click()',
      'page.off("dialog", fn)',
    ]);
  });

  it("sets no answer for a dialog that never came, which a later one would get", async () => {
    expect((await calls([accept])).slice(1)).toEqual(['page.locator("#delete").click()']);
    expect(write([accept]).code).toMatch(/\/\/ .*no dialog/i);
  });
});

describe("tabs", () => {
  const open: SelectorStep = { type: "click", selector: "#open" };
  const go: SelectorStep = { type: "tab", do: "switch", index: 1 };

  it("goes on in the tab a step opened", async () => {
    const code = write([open, go, { type: "click", selector: "#there" }], {}, [{ opened: [1] }, { next: 1 }, { tab: 1, next: 1 }]).code;
    const run = await runGenerated(code);
    expect(run.calls.slice(1)).toEqual([
      'context.waitForEvent("page")',
      'page.locator("#open").click()',
      "<page>.bringToFront()",
      '<page>.locator("#there").click()',
      expect.stringMatching(/^expect\(<page>\)\.toHaveURL/),
      expect.stringMatching(/^expect\(<page>\.getByRole/),
    ]);
  });

  it("closes a tab, and goes on in the one before", async () => {
    const steps: SelectorStep[] = [open, go, { type: "tab", do: "close" }, { type: "click", selector: "#a" }];
    const got = await calls(steps, {}, [{ opened: [1] }, { next: 1 }, { tab: 1, next: 0, closed: 1 }, {}]);
    expect(got.slice(-2)).toEqual(["<page>.close()", 'page.locator("#a").click()']);
  });

  it("says that a list of the tabs is left out", () => {
    const { code, fixme } = write([{ type: "tab", do: "list" }]);
    expect(code).toMatch(/\/\/ .*tabs/);
    expect(fixme).toEqual([]);
  });

  it("does not guess which tab is meant", async () => {
    const several = write([open, go], {}, [{ opened: [1, 2] }, { next: 1 }]);
    const before = write([go], {}, [{ next: 1 }]);
    for (const { code, fixme } of [several, before]) {
      expect(syntaxErrors(code)).toEqual([]);
      expect((await runGenerated(code)).declared).toBe("fixme");
      expect(fixme).toHaveLength(1);
    }
  });

  it("answers dialogs and requests of every tab once there are several", async () => {
    const got = await calls([{ ...open, on_dialog: "accept" }], { rules: [{ url: "**/x", status: 500 }] }, [{ opened: [1], dialogs: [{ type: "confirm", answer: "accepted" }] }]);
    expect(got[0]).toBe('context.route("**/x", fn)');
    expect(got).toContain('context.once("dialog", fn)');
  });
});

describe("simulated answers", () => {
  /** What the handler of the only rule does with a request. */
  async function answer(rule: RecordedRun["rules"][number], method = "GET", over: Partial<RecordedRun> = {}): Promise<unknown[]> {
    const { code } = write([], { rules: [rule], ...over });
    expect(syntaxErrors(code)).toEqual([]);
    const run = await runGenerated(code, new Proxy({}, { get: (_t, name) => `$${String(name)}` }));
    expect(run.use).toMatchObject({ serviceWorkers: "block" });
    const done: unknown[] = [];
    const say = (what: string) => (value: unknown) => void done.push(what, value);
    await run.routes[0]!.handler({ request: () => ({ method: () => method }), fulfill: say("fulfill"), abort: say("abort"), fallback: say("fallback") });
    return done;
  }

  it("gives the same answer", async () => {
    expect(await answer({ url: "**/api", status: 500 })).toEqual(["fulfill", { status: 500 }]);
    expect(await answer({ url: "**/api", json: { a: [1, null, "`${x}`"] } })).toEqual(["fulfill", { json: { a: [1, null, "`${x}`"] } }]);
    expect(await answer({ url: "**/api", body: "<p>", headers: { "X-A": "1" } })).toEqual([
      "fulfill",
      { headers: { "x-a": "1" }, contentType: "text/html; charset=utf-8", body: "<p>" },
    ]);
    expect(await answer({ url: "**/api", json: [], headers: { "Content-Type": "application/vnd.x+json" } })).toEqual(["fulfill", { contentType: "application/vnd.x+json", json: [] }]);
    expect(await answer({ url: "**/api", body_file: "fixtures/a.json" })).toEqual(["fulfill", { contentType: "application/json", path: "fixtures/a.json" }]);
    expect(await answer({ url: "**/api", fail: true })).toEqual(["abort", "connectionfailed"]);
    expect(await answer({ url: "**/api", status: 204, delay_ms: 5 })).toEqual(["fulfill", { status: 204 }]);
  });

  it("leaves other methods to the rules after it", async () => {
    expect(await answer({ url: "**/api", method: "post", status: 201 })).toEqual(["fallback", undefined]);
    expect(await answer({ url: "**/api", method: "post", status: 201 }, "POST")).toEqual(["fulfill", { status: 201 }]);
  });

  it("keeps the keys of made-up data as they are", async () => {
    const json = JSON.parse('{"__proto__": {"a": 1}, "a-b": 2}') as unknown;
    const [, given] = (await answer({ url: "**/api", json })) as [string, { json: object }];
    expect(Object.keys(given.json)).toEqual(["__proto__", "a-b"]);
  });

  it("registers them last to first, since Playwright asks the last one first", async () => {
    const run = await runGenerated(write([], { rules: [{ url: "**/a", status: 200 }, { url: "**/b", status: 200 }] }).code);
    expect(run.routes.map((r) => r.url)).toEqual(["**/b", "**/a"]);
    expect(run.calls[2]).toMatch(/^page\.goto/);
  });

  it("answers nothing once the browser is offline", async () => {
    const { code } = write([{ type: "offline" }], { rules: [{ url: "**/a", status: 200 }] });
    const run = await runGenerated(code);
    const done: unknown[] = [];
    await run.routes[0]!.handler({ request: () => ({ method: () => "GET" }), fulfill: () => done.push("fulfill"), abort: (why: string) => done.push(why) });
    expect(done).toEqual(["internetdisconnected"]);
  });

  it("goes offline before the steps when the call did", async () => {
    expect(await calls([{ type: "click", selector: "#a" }], { offline: true })).toEqual([
      'page.goto("http://localhost:3000/login")',
      "context.setOffline(true)",
      'page.locator("#a").click()',
    ]);
  });

  it("keeps a token in an answer out", async () => {
    const { code, env } = write([], { rules: [{ url: "**/api", json: { access_token: "abcd-1234-efgh", user: "Ann" }, headers: { "set-cookie": "sid=abc12345; Path=/" } }] });
    expect(code).not.toMatch(/abcd-1234|abc12345/);
    expect(code).toContain('"Ann"');
    expect(env.map((e) => e.name)).toEqual(["TEST_SET_COOKIE", "TEST_ACCESS_TOKEN"]);
  });
});

const AWKWARD = [
  'double " quotes',
  "single ' quotes",
  "a `backtick`",
  "${process.exit(1)}",
  "`${alert(1)}`",
  "two\nlines\r\nand a tab\t",
  "back\\slash \\n \\",
  "*/ // <!-- </script>",
  "line\u2028and\u2029paragraph",
  "zero\u200bwidth and \u202ebidi",
  "\ud800 half a character",
  "Tiếng Việt \u65e5\u672c\u8a9e 🚀 👩‍💻",
  '"); await page.goto("http://evil.test/"); ("',
];

describe("text of any kind", () => {
  it.each(AWKWARD)("arrives as it was given: %j", async (text) => {
    const { code } = write([{ type: "fill", selector: text, value: text }], { name: `n ${text}`, end: { url: "http://localhost:3000/", headings: [{ name: text }] } }, [{ matched: [2] }]);
    expect(syntaxErrors(code)).toEqual([]);
    const run = await runGenerated(code);
    expect(run.title).toBe(`n ${text}`);
    expect(run.calls.slice(1)).toEqual([
      `page.locator(${JSON.stringify(text)}).first().fill(${JSON.stringify(text)})`,
      expect.stringMatching(/toHaveURL/),
      `expect(page.getByRole("heading", {name: ${JSON.stringify(text)}})).toBeVisible()`,
    ]);
  });

  it("writes characters that cannot be seen as what they are", () => {
    const { code } = write([{ type: "fill", selector: "#a", value: "a\u202eb\u200bc\u2028d" }]);
    expect(code).toContain('"a\\u202eb\\u200bc\\u2028d"');
    expect(code).not.toMatch(/[^\n\x20-\x7e]/);
  });
});

describe("the two checks at the end", () => {
  const at = (url: string, over: Partial<RecordedRun> = {}): RegExp => {
    const { code } = write([], { ...over, end: { url, headings: [] } });
    const line = /toHaveURL\((.*)\);/.exec(code)![1]!;
    return new Function(`return ${line}`)() as RegExp;
  };

  it("checks the path, without the query", () => {
    expect(String(at("http://localhost:3000/dashboard"))).toBe("/\\/dashboard$/");
    const listed = at("http://localhost:3000/search?q=shoes&token=abc#top");
    expect(listed.test("http://localhost:3000/search?q=other")).toBe(true);
    expect(listed.test("http://localhost:3000/search")).toBe(true);
    expect(listed.test("http://localhost:3000/search/none")).toBe(false);
    expect(String(listed)).not.toMatch(/shoes|abc/);
  });

  it("does not take every address for the start page", () => {
    const home = at("http://localhost:3000/");
    expect(home.test("http://localhost:3000/")).toBe(true);
    expect(home.test("http://localhost:3000/login/")).toBe(false);
  });

  it("keeps the route of an app that has it after the #", () => {
    const route = at("http://localhost:3000/app?x=1#/orders?page=2");
    expect(route.test("http://localhost:3000/app?x=2#/orders")).toBe(true);
    expect(route.test("http://localhost:3000/app?x=2#/login")).toBe(false);
  });

  it("lets the parts change that a server makes up", () => {
    const order = at("http://localhost:3000/orders/84213/done");
    expect(order.test("http://localhost:3000/orders/84214/done")).toBe(true);
    expect(order.test("http://localhost:3000/orders/84214")).toBe(false);
    expect(at("http://x.test/o/3f2b8c1e-9d4a-4c1b-8f0e-1a2b3c4d5e6f").test("http://x.test/o/11112222-9d4a-4c1b-8f0e-1a2b3c4d5e6f")).toBe(true);
  });

  it("keeps a number the caller gave", () => {
    const steps: SelectorStep[] = [{ type: "goto", url: "http://localhost:3000/orders/7" }];
    const { code } = playwrightTest(recorded(steps, { end: { url: "http://localhost:3000/orders/7/edit", headings: [] } }));
    expect(code).toContain("/\\/orders\\/7\\/edit$/");
  });

  it("escapes what means something in a pattern", () => {
    const odd = at("http://localhost:3000/a.b(c)+d");
    expect(odd.test("http://localhost:3000/a.b(c)+d")).toBe(true);
    expect(odd.test("http://localhost:3000/aXb(c)+d")).toBe(false);
  });

  it("takes a secret in the path out of the pattern", () => {
    const { code } = write([], { end: { url: "http://localhost:3000/reset/abcdef0123456789abcd/form", headings: [] } });
    expect(code).not.toContain("abcdef0123456789");
    expect(code).toContain("/\\/reset\\/[^/?#]+\\/form$/");
  });

  it("says so when there is no heading to check", () => {
    const { code, notes } = write([], { end: { url: "http://localhost:3000/a", headings: [] } });
    expect(code).not.toContain("getByRole");
    expect(notes.join()).toMatch(/heading/);
  });

  it("takes a heading by pattern, exactly, or the first of several", () => {
    const heading = (h: RecordedRun["end"]["headings"][number]) => /getByRole\((.*)\)\.toBeVisible/.exec(write([], { end: { url: "http://x.test/", headings: [h] } }).code)![1];
    expect(heading({ name: "Order 12 placed", pattern: "Order \\d+ placed" })).toBe('"heading", { name: /Order \\d+ placed/ })');
    expect(heading({ name: "Cart", exact: true })).toBe('"heading", { name: "Cart", exact: true })');
    expect(heading({ name: "Cart", exact: true, first: true })).toBe('"heading", { name: "Cart", exact: true }).first()');
  });
});

describe("secrets", () => {
  /** `value` as it is, and as it reads in an address, in Base64 and in JSON. */
  const forms = (value: string): string[] => [
    value,
    encodeURIComponent(value),
    ...[0, 1, 2].map((n) => Buffer.from("x".repeat(n) + value).toString("base64").slice(n === 0 ? 0 : 4, -4)),
    JSON.stringify(value).slice(1, -1),
  ];
  const clean = (code: string, value: string): void => {
    for (const form of forms(value)) expect(code).not.toContain(form);
  };

  it.each([
    ["a password field", { sensitive: true, names: [] }, 'p"a ss/w+rd=1'],
    ["a one-time code", { sensitive: false, names: ["one-time-code"] }, "493028"],
    ["a code, by its label", { sensitive: false, names: ["Verification code"] }, "493028"],
    ["a card number, by its field", { sensitive: false, names: ["cc-number"] }, "4242424242424242"],
    ["a card's expiry", { sensitive: false, names: ["cc-exp"] }, "12/2031"],
    ["a card number, by its digits", { sensitive: false, names: ["Number"] }, "4242 4242 4242 4242"],
    ["a token, by its form", { sensitive: false, names: ["note"] }, "ghp_abcdefghijklmnopqrstuvwxyz0123"],
    ["a field that could not be looked at", undefined, "whatever-1"],
  ])("does not write %s", (_name, field, value) => {
    const { code, env } = write([{ type: "fill", selector: "#it", value }], {}, [{ field }]);
    clean(code, value);
    expect(code).toContain('.fill(process.env.TEST_IT ?? "")');
    expect(env.map((e) => e.name)).toEqual(["TEST_IT"]);
  });

  it("writes an ordinary value", () => {
    for (const names of [["state"], ["author"], ["username", "Email"], ["search"], ["One-time donation"], ["Map assets"]]) {
      expect(write([{ type: "fill", selector: "#it", value: "Texas" }], {}, [{ field: { sensitive: false, names } }]).code).toContain('.fill("Texas")');
    }
  });

  it("does not write a key pressed in a secret field", () => {
    const { code } = write([{ type: "press", key: "7" }, { type: "press", key: "Enter" }, { type: "press", key: "j" }], {}, [{ field: secretField }, { field: secretField }, { field: plainField }]);
    expect(code).toContain('keyboard.press(process.env.TEST_KEY ?? "")');
    expect(code).toContain('keyboard.press("Enter")');
    expect(code).toContain('keyboard.press("j")');
  });

  it("does not write the same value elsewhere, or inside another", () => {
    const steps: SelectorStep[] = [
      { type: "fill", selector: "#user", value: "s3cret-pw" },
      { type: "fill", selector: "#pw", value: "s3cret-pw" },
      { type: "fill", selector: "#note", value: "it is s3cret-pw!" },
    ];
    const { code, env } = write(steps, {}, [{}, { field: secretField }, {}]);
    clean(code, "s3cret-pw");
    expect(env.map((e) => e.name)).toEqual(["TEST_PW", "TEST_NOTE"]);
    expect(code.match(/TEST_PW \?\?/g)).toHaveLength(2);
  });

  it("does not write a secret of the project that was typed into an ordinary field", () => {
    const { code } = write([{ type: "fill", selector: "#a", value: "pr0ject-key" }], { projectSecrets: ["pr0ject-key"] });
    clean(code, "pr0ject-key");
  });

  it("gives two values two names, and reads names from any selector", () => {
    const fill = (selector: string, value: string): SelectorStep => ({ type: "fill", selector, value });
    const { env } = write(
      [fill("#pw", "first-value-1"), fill("form #pw", "second-value-2"), fill("input[name='user[pin]']", "0000-1"), fill("div > input", "third-value-3"), fill("//input[2]", "fourth-value-4")],
      {},
      Array.from({ length: 5 }, () => ({ field: secretField })),
    );
    expect(env.map((e) => e.name)).toEqual(["TEST_PW", "TEST_PW_2", "TEST_USER_PIN", "TEST_INPUT", "TEST_INPUT_2"]);
  });

  it("takes a token out of an address, and puts it back when the test runs", async () => {
    const token = "abcdef0123456789abcd";
    const steps: SelectorStep[] = [
      { type: "goto", url: `http://localhost:3000/reset/${token}?next=/a&access_token=x%2Fy%20z%2Bw#tab` },
      { type: "goto", url: "http://ann:p%40ss-word@localhost:3000/" },
    ];
    const { code, env } = write(steps);
    for (const secret of [token, "x%2Fy", "x/y z", "p%40ss", "p@ss-word"]) expect(code).not.toContain(secret);
    expect(env.map((e) => e.name)).toEqual(["TEST_RESET_TOKEN", "TEST_ACCESS_TOKEN", "TEST_URL_USER", "TEST_URL_PASSWORD"]);
    const run = await runGenerated(code, { TEST_RESET_TOKEN: token, TEST_ACCESS_TOKEN: "x/y z+w", TEST_URL_USER: "ann", TEST_URL_PASSWORD: "p@ss-word" });
    expect(run.calls.slice(1, 3)).toEqual([
      `page.goto("http://localhost:3000/reset/${token}?next=/a&access_token=x%2Fy%20z%2Bw#tab")`,
      'page.goto("http://ann:p%40ss-word@localhost:3000/")',
    ]);
  });

  it.each<[string, Partial<RecordedRun>, SelectorStep[]]>([
    ["the name", { name: "sign in with hunter2-secret" }, []],
    ["the name, encoded", { name: `x ${Buffer.from("hunter2-secret").toString("base64")}` }, []],
    ["the address", { url: "http://localhost:3000/a?q=hunter2-secret" }, []],
    ["a selector", {}, [{ type: "click", selector: "text=hunter2-secret" }]],
    ["an answer", { rules: [{ url: "**/a", body: "hello hunter2-secret" }] }, []],
    ["an answer's data", { rules: [{ url: "**/a", json: { a: ["hunter2-secret"] } }] }, []],
    ["a pattern", { rules: [{ url: "**/hunter2-secret", status: 200 }] }, []],
    ["a file", {}, [{ type: "upload", selector: "#a", files: ["hunter2-secret.png"] }]],
  ])("does not write the test when a secret is also in %s", (_where, over, steps) => {
    const run = recorded([{ type: "fill", selector: "#p", value: "hunter2-secret" }, ...steps], over, [{ field: secretField }]);
    let message = "";
    try {
      playwrightTest(run);
    } catch (err) {
      expect(err).toBeInstanceOf(NotWritableError);
      message = (err as Error).message;
    }
    expect(message).toMatch(/secret/i);
    expect(message).not.toContain("hunter2");
  });

  it("checks another heading when the first one shows a secret", () => {
    const steps: SelectorStep[] = [{ type: "fill", selector: "#p", value: "hunter2-secret" }];
    const headings = [{ name: "Your password is hunter2-secret" }, { name: "Account" }];
    const { code } = write(steps, { end: { url: "http://localhost:3000/", headings } }, [{ field: secretField }]);
    expect(code).toContain('name: "Account"');
  });

  it("is not stopped by a password that is an ordinary word", () => {
    const { code } = write([{ type: "fill", selector: "#password", value: "password" }, { type: "fill", selector: "#a", value: "test" }], {}, [{ field: secretField }, { field: secretField }]);
    expect(code).toContain('page.locator("#password").fill(process.env.TEST_PASSWORD ?? "")');
    expect(() => write([{ type: "fill", selector: "#p", value: "password" }], { url: "http://x.test/?q=password" }, [{ field: secretField }])).toThrow(NotWritableError);
  });

  it("hides the filled secrets in a screenshot", async () => {
    const steps: SelectorStep[] = [{ type: "fill", selector: "#card", value: "4242424242424242" }, { type: "screenshot" }];
    expect(await calls(steps)).toContain('page.screenshot({fullPage: true, mask: [page.locator("#card")]})');
  });
});
