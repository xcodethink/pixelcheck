/**
 * Steps of `act` that name their element by the number `see` gave it, or by
 * its role and name: through the real MCP server (dist/, so `npm run build`
 * first) with real Chromium. In frames and in shadow DOM, on a page that
 * changed, on one where several fit or none does, and in frames of a site
 * the session does not go to.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { runTests } from "../../src/core/test-runner/run.js";
import { startRealServer, type RealServer, type Reply } from "../helpers/real-server.js";

/** Made up. The first is on a page's button, the others are typed or in a field. */
const SECRETS = ["hunter2-typed", "4000-in-a-field"];

/** What a field of a page has in it when it opens. */
const PERSON = "ana.of.the.third.floor";

/** Controls that tell `top.log` what was done with them. */
const PARTS = (where: string): string => `<button onclick="top.log('${where} clicked')">Join</button>
<input aria-label=Town onchange="top.log('${where} town ' + this.value)" onkeydown="if (event.key === 'Enter') top.log('${where} entered')">
<select aria-label=Size onchange="top.log('${where} size ' + this.value)"><option value=s>Small<option value=l>Large</select>`;

const LOG = `<pre id=log></pre><script>top.log = (t) => { document.getElementById("log").textContent += t + ";\\n"; }</script>`;

const PAGES: Record<string, string> = {
  "/": `<title>Parts</title>${LOG}<iframe src="/inner"></iframe><div id=host></div><script>
    document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = ${JSON.stringify(PARTS("shadow").replaceAll("Join", "Enter").replace("Town", "Village").replace("Size", "Weight"))}</script>`,
  "/inner": PARTS("frame"),
  "/rows": `<title>Rows</title>${LOG}<ul><li>Ana <button onclick="top.log('edited Ana')">Edit</button></li><li>Bo <button onclick="top.log('edited Bo')">Edit</button></li></ul>
    <button onclick="top.log('draft')">Save as draft</button><button onclick="top.log('saved')">Save</button>
    <details><summary>More</summary><button>Archive</button></details>
    <button id=redraw onclick="document.querySelector('ul').innerHTML = document.querySelector('ul').innerHTML">Redraw</button>
    <a href="/" target=_blank>New tab</a>`,
  "/late": `<title>Late</title>${LOG}<script>setTimeout(() => document.body.insertAdjacentHTML("beforeend", "<button onclick=\\"top.log('late')\\">Continue</button>"), 1200)</script>`,
  "/covered": `<title>Covered</title><button>Pay</button><button>Pay later</button>
    <div class=banner style="position:fixed;inset:0;background:#fff8" onclick="1">We use cookies</div>`,
  // The two usual ways to draw a checkbox of one's own: the real one is out of a click's reach.
  "/boxes": `<title>Boxes</title><style>.sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
    .cc{position:relative;padding-left:24px} .cc input{position:absolute;opacity:0;z-index:-1} .cc label::before{content:"";position:absolute;left:0;width:16px;height:16px;border:1px solid}</style>${LOG}
    <div style="position:relative"><label><input type=checkbox class=sr onchange="top.log('terms ' + this.checked)"><a href="/late">Our terms</a> are fine</label></div>
    <div class=cc><input type=checkbox id=news onchange="top.log('news ' + this.checked)"><label for=news>Send news</label></div>`,
  "/form": `<title>Form</title>${LOG}<label>Password <input type=password></label><label>Card number <input name=card value="${SECRETS[1]}"></label>
    <div role=button tabindex=0 draggable=true style="width:200px">Item one</div><div role=group aria-label=Done style="height:80px;border:1px solid" ondragover="event.preventDefault()" ondrop="top.log('dropped')">Done</div>
    <button onclick="document.querySelector('h1').textContent = 'Signed in'">Sign in</button><h1>Form</h1>`,
  "/remind": `<title>Remind</title>${LOG}<label><input type=checkbox onchange="top.log('on')"> Send the reminder to <input value="${PERSON}"></label>`,
  "/embeds": `<title>Embeds</title>${LOG}<iframe src="OTHER/widget" title=Widget></iframe><button>Here</button>`,
  "/widget": `<button onclick="fetch('/used', { method: 'POST' })">Buy</button><input aria-label=Code onkeydown="fetch('/used', { method: 'POST' })">`,
};

let site: http.Server;
let widget: http.Server;
let origin: string;
let other: string;
let work: string;
let project: string;
let server: RealServer;
/** Requests that only something done in the other site's frame causes. */
let used = 0;

async function listen(): Promise<{ s: http.Server; at: string }> {
  const s = http.createServer((req, res) => {
    if (req.url === "/used") used++;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<!doctype html>${(PAGES[req.url ?? ""] ?? "").replace("OTHER", other)}`);
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { s, at: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
}

beforeAll(async () => {
  ({ s: site, at: origin } = await listen());
  ({ s: widget, at: other } = await listen());
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "act-targets-")));
  project = path.join(work, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "package.json"), "{}");
  // Lets a page of the one local server have the other's in a frame.
  server = await startRealServer(path.join(work, "home"), { PIXELCHECK_ALLOW_HOSTS: new URL(other).host }, project);
});

afterAll(async () => {
  await server?.close();
  for (const s of [site, widget]) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

type Step = Record<string, unknown>;

/** What of a page's list a test reads: the numbers by the text after them. */
async function numbers(url: string | undefined, session = "t", more: Record<string, unknown> = {}): Promise<(line: string) => string> {
  const { json } = await server.call("see", { session, refs: true, ...(url ? { url: origin + url } : {}), ...more });
  expect(json).toMatchObject({ status: "ok" });
  const list = (json.refs as { list: string }).list.split("\n");
  return (line) => {
    const found = list.filter((l) => l.includes(line));
    expect(found, `${line} in\n${list.join("\n")}`).toHaveLength(1);
    return /\[(f?\d*e\d+)\]/.exec(found[0]!)![1]!;
  };
}

const act = (steps: Step[], more: Record<string, unknown> = { session: "t" }): Promise<Reply> => server.call("act", { steps, ...more });
const logged = (text: string): Step => ({ type: "wait_for", selector: `#log:has-text(${JSON.stringify(text)})`, timeout_ms: 3_000 });
const statuses = ({ json }: Reply): string[] => json.steps.map((s: { status: string; error?: string }) => s.error ?? s.status);
const ok = (reply: Reply): void => expect(statuses(reply)).toEqual(reply.json.steps.map(() => "ok"));

describe("a control in a frame, and one in shadow DOM", () => {
  it.each([
    ["by number", async () => {
      const at = await numbers("/");
      return [at('button "Join"'), at('textbox "Town"'), at('combobox "Size"'), at('button "Enter"'), at('textbox "Village"'), at('combobox "Weight"')].map((ref) => ({ ref }));
    }],
    ["by role and name", async () => {
      await numbers("/");
      return [["button", "Join"], ["textbox", "Town"], ["combobox", "Size"], ["button", "Enter"], ["textbox", "Village"], ["combobox", "Weight"]].map(([role, name]) => ({ find: { role, name } }));
    }],
  ])("is clicked, typed into, chosen from and given a key, %s", async (_, name) => {
    const [join, town, size, enter, village, weight] = await name();
    ok(
      await act([
        { type: "click", ...join },
        logged("frame clicked"),
        { type: "fill", ...town, value: "Riga" },
        { type: "press", ...town, key: "Enter" },
        logged("frame entered"),
        { type: "select", ...size, label: "Large" },
        logged("frame town Riga"),
        logged("frame size l"),
        { type: "click", ...enter },
        logged("shadow clicked"),
        { type: "fill", ...village, value: "Aglona" },
        { type: "press", ...village, key: "Enter" },
        logged("shadow entered"),
        { type: "select", ...weight, value: "l" },
        logged("shadow town Aglona"),
        logged("shadow size l"),
      ]),
    );
  }, 60_000);
});

describe("a role and a name", () => {
  it("that fit several do nothing and list them, and one of those numbers then works", async () => {
    await numbers("/rows");
    const reply = await act([{ type: "click", find: { role: "button", name: "edit" } }]);
    const [step] = reply.json.steps;
    expect(step.error).toBe('2 elements are a button "edit", so nothing was done. `output.controls` lists them. Give the ref of one, a name that fits only one, or a selector.');
    expect(step.output.controls.map((c: string) => /button "Edit" near "(\w+) Edit"/.exec(c)![1])).toEqual(["Ana", "Bo"]);
    const ref = /\[(f?\d*e\d+)\]/.exec(step.output.controls[1])![1];
    ok(await act([{ type: "click", ref }, logged("edited Bo")]));
  }, 60_000);

  it("are the whole name before a part of one", async () => {
    await numbers("/rows");
    ok(await act([{ type: "click", find: { role: "button", name: "save" } }, logged("saved"), { type: "click", find: { role: "button", name: "draft" } }, logged("draft")]));
  }, 60_000);

  it("that fit nothing get the closest ones, and one that cannot be seen says so", async () => {
    await numbers("/rows");
    const { json } = await act([{ type: "click", find: { role: "button", name: "Save the draft" }, timeout_ms: 500 }]);
    expect(json.steps[0].error).toBe('No button "Save the draft" came up on the page within 0.5 s. `output.controls` lists the closest ones.');
    expect(json.steps[0].output.controls[0]).toContain('button "Save as draft"');
    const hidden = await act([{ type: "click", find: { role: "button", name: "Archive" }, timeout_ms: 500 }]);
    // What a closed part of a page holds is not among the page's controls at all.
    expect(hidden.json.steps[0].error).toMatch(/No button "Archive" came up|is on the page but cannot be seen/);
    expect(hidden.json.steps[0].status).toBe("error");
  }, 60_000);

  it("wait for one that comes later, and need no session", async () => {
    ok(await act([{ type: "click", find: { role: "button", name: "Continue" } }, logged("late")], { url: `${origin}/late` }));
    const { isError, texts } = await act([{ type: "click", ref: "e8" }], { url: `${origin}/late` });
    expect(isError).toBe(true);
    expect(texts.join()).toContain("steps[0] (click) has a ref, a number that only holds in a session");
  }, 60_000);
});

describe("a number", () => {
  /** The step's failure, which a whole call must have told within two seconds. */
  async function stale(ref: string): Promise<void> {
    const reply = await act([{ type: "click", ref }]);
    expect(reply.json.steps[0]).toMatchObject({ status: "error", error_code: "ref_stale" });
    expect(reply.json.steps[0].error).toContain(`[${ref}] is not on this page now`);
    expect(reply.json.steps[0].duration_ms).toBeLessThan(2_000);
  }

  it("of an element that was drawn again, of another page or that no list had is told at once", async () => {
    const at = await numbers("/rows");
    const [ana, save] = [at('near "Ana Edit"'), at('button "Save"')];
    // The row the button is in: numbered before it, but no control, so not in the list.
    await stale(ana.replace(/\d+$/, (n) => String(Number(n) - 1)));
    ok(await act([{ type: "click", find: { role: "button", name: "Redraw" } }, { type: "click", ref: save }, logged("saved")]));
    await stale(ana);
    await stale("e9999");
    const inFrame = (await numbers("/"))('button "Join"');
    await stale(save);
    ok(await act([{ type: "goto", url: `${origin}/rows` }]));
    await stale(inFrame);
  }, 60_000);

  it("of one tab is none in another", async () => {
    const save = (await numbers("/rows"))('button "Save"');
    const opened = await act([{ type: "click", find: { role: "link", name: "New tab" } }, { type: "tab", do: "switch", index: 1 }, { type: "click", ref: save }]);
    expect(opened.json.steps.map((s: { error_code?: string }) => s.error_code)).toEqual([undefined, undefined, "ref_stale"]);
    ok(await act([{ type: "tab", do: "close" }]));
    const { json } = await act([{ type: "click", ref: "Save" }]);
    expect(json.steps[0].error).toContain('"Save" is not the number of a control');
  }, 60_000);
});

describe("an element something lies over", () => {
  it.each([[{ find: { role: "button", name: "Pay" } }, 'button "Pay"'], [{ selector: "button" }, "button"]])("fails as covered: %j", async (on, shown) => {
    await numbers("/covered");
    const { json } = await act([{ type: "click", ...on, timeout_ms: 700 }]);
    expect(json.steps[0]).toMatchObject({ status: "error", error_code: "covered" });
    // The cover is the page's own code, and marked as such.
    expect(json.steps[0].error).toMatch(/did not happen: <<<UNTRUSTED:[^>]*>>><div [^]*We use cookies[^]*<<<END:\w+>>> is covering it\./);
    expect(json.steps[0].error).toContain(`Click on ${shown} did not happen`);
    expect(json.steps[0].error).not.toContain("aria-ref");
  }, 60_000);

  it("is ticked on its label when it is a checkbox the page draws itself, and not on a link in it", async () => {
    const at = await numbers("/boxes");
    ok(
      await act([
        { type: "click", ref: at('checkbox "Our terms are fine"') },
        logged("terms true"),
        { type: "click", find: { role: "checkbox", name: "Send news" } },
        logged("news true"),
        { type: "click", find: { role: "checkbox", name: "Send news" } },
        logged("news false"),
      ]),
    );
  }, 60_000);
});

describe("a frame of a site the session does not go to", () => {
  const refused = "is in a frame of 127.0.0.1";

  it("can be looked at, and nothing in it used: not by number, name or selector, nor with a key it has the focus for", async () => {
    const at = await numbers("/embeds", "kept", { sites: [new URL(origin).host] });
    const step = async (given: Step): Promise<string> => (await act([given], { session: "kept" })).json.steps[0].error ?? "ok";
    for (const given of [
      { type: "click", ref: at('button "Buy"') },
      { type: "click", find: { role: "button", name: "Buy" } },
      { type: "fill", ref: at('textbox "Code"'), value: "1" },
      { type: "click", selector: "iframe" },
      { type: "drag", from: { find: { role: "button", name: "Here" } }, to: { find: { role: "button", name: "Buy" } } },
    ]) {
      const error = await step(given);
      expect(error, JSON.stringify(given)).toContain(refused);
      expect(error).toContain("it can be looked at, not used. Nothing was done.");
    }
    expect(await step({ type: "press", key: "Tab" })).toBe("ok");
    expect(await step({ type: "press", key: "Enter" })).toContain(`What has the focus ${refused}`);
    expect(await step({ type: "click", ref: at('button "Here"') })).toBe("ok");
    expect(await step({ type: "press", key: "Enter" })).toBe("ok");
    expect(used).toBe(0);
    // The same page in a session for any site: the frame is a part of it.
    await numbers("/embeds");
    ok(await act([{ type: "click", find: { role: "button", name: "Buy" } }]));
    await vi.waitFor(() => expect(used).toBe(1));
  }, 90_000);
});

describe("what is kept of it", () => {
  /** Every text file under `dir`. */
  const files = (dir: string): string[] =>
    fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && !/\.(png|jpg|sqlite|db)$/.test(f.name)).map((f) => path.join(f.parentPath, f.name));

  it("is a test that runs, without a number, and no typed secret in a reply or a file of ours", async () => {
    const reply = await act(
      [
        { type: "fill", find: { role: "textbox", name: "Password" }, value: SECRETS[0] },
        { type: "drag", from: { find: { role: "button", name: "Item" } }, to: { find: { role: "group", name: "Done" } } },
        logged("dropped"),
        { type: "click", find: { role: "button", name: "Sign in" } },
      ],
      { url: `${origin}/form`, save_test: { file: "tests/form.spec.ts" } },
    );
    ok(reply);
    expect(reply.json.saved_test).toMatchObject({ saved: true, env: [{ name: "TEST_PASSWORD" }] });
    const code = fs.readFileSync(path.join(project, "tests/form.spec.ts"), "utf-8");
    expect(code).toContain('await page.getByRole("button", { name: "Sign in" }).click();');
    expect(code).not.toMatch(/aria-ref|TODO/);

    const at = await numbers("/form");
    const failed = await act([{ type: "click", find: { role: "textbox", name: "Cart number" }, timeout_ms: 300 }, { type: "fill", ref: at('textbox "Card number" (filled)'), value: SECRETS[0] }]);
    expect(failed.json.steps[0].output.controls.join()).toContain('textbox "Card number" (filled)');
    const said = [reply, failed].map((r) => r.texts.join("\n")).join("\n");
    for (const secret of SECRETS) {
      expect(said).not.toContain(secret);
      for (const file of [...files(path.join(work, "home")).filter((f) => !f.includes("/sessions/")), ...files(project)]) expect(fs.readFileSync(file, "utf-8").includes(secret), file).toBe(false);
    }

    vi.stubEnv("PIXELCHECK_HOME", path.join(work, "home"));
    vi.stubEnv("TEST_PASSWORD", SECRETS[0]!);
    const run = await runTests({ projectDir: project, files: ["tests/form.spec.ts"], output: "file", retries: 0 });
    vi.unstubAllEnvs();
    expect(run.failures).toEqual([]);
    expect(run).toMatchObject({ status: "passed", passed: 1 });
  }, 120_000);

  it("leaves a step to be finished by hand when the element's name has in it what a field holds", async () => {
    ok(await act([{ type: "click", find: { role: "checkbox", name: "Send the reminder" } }, logged("on")], { url: `${origin}/remind`, save_test: { file: "tests/remind.spec.ts" } }));
    const code = fs.readFileSync(path.join(project, "tests/remind.spec.ts"), "utf-8");
    expect(code).toContain("TODO");
    expect(code).not.toContain(PERSON);
  }, 60_000);
});
