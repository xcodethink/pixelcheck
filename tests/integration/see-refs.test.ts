/**
 * `see` with `refs`, through the real MCP server (dist/, so `npm run build`
 * first) with a real browser: which controls are listed, that no field's
 * value is, and that the list keeps up with the page.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { refLines, takeRefs } from "../../src/core/refs/snapshot.js";
import { startRealServer, type RealServer } from "../helpers/real-server.js";

const SECRETS = ["hunter2-pw", "4111222233334444", "739154", "a private note", "typed in place", "in-label-7", "4000-in-frame"];

const FORM = `<title>Pay</title><h1>Pay</h1>
<input type=password aria-label=Password value="${SECRETS[0]}">
<input name=card placeholder="Card number" value="${SECRETS[1]}">
<input autocomplete=one-time-code aria-label=Code value="${SECRETS[2]}">
<textarea aria-label=Note>${SECRETS[3]}</textarea>
<div contenteditable aria-label=Editor>${SECRETS[4]}</div><div contenteditable>${SECRETS[4]}</div>
<label><input type=checkbox> Remind me in <input value="${SECRETS[5]}"> days</label>
<fieldset><div contenteditable>${SECRETS[4]}</div><textarea>${SECRETS[3]}</textarea><select><option>${SECRETS[5]}</select><div role=textbox tabindex=0>${SECRETS[4]}</div>
<button>Ask</button><button>Ask</button><input value="${SECRETS[5]}"></fieldset>
<input aria-label=Email>
<label><input type=checkbox checked> Subscription on</label><label>Sizes <select><option value=s>S</select></label>`;

const CONTROLS = `<title>Controls</title><button data-testid=save>Save</button><button disabled>Off</button>
<a href="/x">Link <div onclick="1"><p>bold</p><p>text</p></div></a><a>not a link</a><details><summary>More</summary>inside</details>
<div onclick="1">By attribute</div><div style="cursor:pointer">By cursor</div><div style="cursor:pointer">Card <a href="/y">Open</a></div>
<div id=shadow></div><iframe src="/inner"></iframe>
<table><tr><td>Ana</td><td><button>Edit</button></td></tr><tr><td>Bo</td><td><button>Edit</button></td></tr></table>
<div style="opacity:0"><button>Ghost 1</button></div><button style="position:absolute;left:-9999px">Ghost 2</button>
<button style="visibility:hidden">Ghost 3</button><div style="height:0;overflow:hidden"><button>Ghost 4</button></div>
<button style="position:fixed;top:200vh">Ghost 5</button><div inert><button>Ghost 6</button></div>
<iframe style="opacity:0" src="/inner"></iframe>
<label style="position:relative"><input type=checkbox style="opacity:0;position:absolute">Drawn tick</label>
<label style="position:relative;display:block;height:20px"><input type=checkbox style="opacity:0;width:0;height:0;margin:0"><span style="position:absolute;inset:0;width:40px;cursor:pointer"></span></label>
<div style="height:60px;overflow:hidden"><div style="height:60px;overflow:auto"><div style="height:900px"></div><button>Scrolled to</button></div></div>
<script>document.getElementById("shadow").attachShadow({mode:"open"}).innerHTML="<button>In shadow</button>"</script>`;

/** Longer than any place it stands in shows of it. */
const LONG_PASSWORD = "hunter2-".repeat(16);
const ADDRESS = `https://me:${LONG_PASSWORD}@files.example/a`;
const row = (words: string): string => `<li>${words} <button>Copy</button></li>`;

const PAGES: Record<string, string> = {
  "/addresses": `<title>Addresses</title><ul>${row(ADDRESS)}${row(`Mirror ${ADDRESS}`)}</ul><div onclick="1">${"a ".repeat(20)}${ADDRESS}</div>`,
  "/embeds": `<title>Embeds</title><iframe src="OTHER/inner"></iframe><button>Here</button>`,
  "/form": FORM,
  "/controls": CONTROLS,
  "/inner": `<button>In frame</button><input aria-label="Card in frame" value="${SECRETS[6]}">`,
  "/dialog": `<title>D</title><button id=open onclick="document.querySelector('dialog').showModal();
    const s = document.getElementById('kept'); s.replaceWith(s.cloneNode(true));">Delete</button><button id=kept>Keep</button>
    <a id=next href="/form">Next</a><dialog><button>Confirm</button></dialog>`,
  "/many": `<title>Many</title>${Array.from({ length: 250 }, (_, i) => `<button>b${i}</button>`).join("")}`,
};

let site: http.Server;
let origin: string;
let other: string;
let home: string;
let server: RealServer;

beforeAll(async () => {
  site = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<!doctype html>${(PAGES[req.url ?? ""] ?? "").replace("OTHER", other)}`);
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  const { port } = site.address() as AddressInfo;
  origin = `http://127.0.0.1:${port}`;
  other = `http://localhost:${port}`;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "see-refs-"));
  server = await startRealServer(home);
});

afterAll(async () => {
  await server?.close();
  site.closeAllConnections();
  await new Promise<void>((r) => site.close(() => r()));
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

interface Refs {
  total: number;
  list: string;
  file?: string;
  frames?: string[];
}
const look = async (page?: string): Promise<{ refs: Refs; lines: string[]; text: string; dir: string }> => {
  const { json } = await server.call("see", { session: "refs", refs: true, ...(page ? { url: origin + page } : {}) });
  expect(json).toMatchObject({ status: "ok", refs: { list: expect.stringMatching(/^<<<UNTRUSTED:/) } });
  const refs = json.refs as Refs;
  const lines = /^<<<[^>]*>>>([^]*)<<<END:/.exec(refs.list)![1]!.split("\n");
  return { refs, lines, text: JSON.stringify(json), dir: path.dirname((json.screenshot as { path: string }).path) };
};
/** The lines without their numbers, which are the browser's to choose. */
const unnumbered = (lines: string[]): string[] => lines.map((l) => l.replace(/\[f?\d*e\d+\]/, "[]"));

describe("see with refs", () => {
  it("says of a field whether it is filled, and never with what", async () => {
    const { lines, text, dir } = await look("/form");
    expect(unnumbered(lines)).toEqual([
      '[] textbox "Password" (filled)',
      '[] textbox "Card number" (filled)',
      '[] textbox "Code" (filled)',
      '[] textbox "Note" (filled)',
      '[] textbox "Editor" (filled)',
      "[] textbox (no name) (filled)",
      '[] checkbox "Remind me in … days" (not checked)',
      "[] textbox (no name) (filled)",
      // Four fields in one group, all filled: the group is told by its buttons.
      '[] textbox (no name) (filled) near "Ask Ask"',
      '[] textbox (no name) (filled) near "Ask Ask"',
      "[] combobox (no name) (filled)",
      '[] textbox (no name) (filled) near "Ask Ask"',
      '[] button "Ask" near "Ask Ask"',
      '[] button "Ask" near "Ask Ask"',
      '[] textbox (no name) (filled) near "Ask Ask"',
      '[] textbox "Email" (empty)',
      // What a checkbox sends is "on", and one letter is in many a name.
      '[] checkbox "Subscription on" (checked)',
      '[] combobox "Sizes" (filled)',
    ]);
    // What the page shows as its own text is not a field's: only the editors'.
    const kept = fs.readdirSync(dir).filter((f) => !/\.(png|jpg)$/.test(f)).map((f) => fs.readFileSync(path.join(dir, f), "utf8"));
    for (const secret of SECRETS.filter((s) => s !== "typed in place")) {
      expect(text).not.toContain(secret);
      for (const file of kept) expect(file).not.toContain(secret);
    }
    expect(lines.join()).not.toContain("typed in place");
  }, 60_000);

  it("shows no part of a password in an address, however little of the address it has room for", async () => {
    const { lines } = await look("/addresses");
    expect(unnumbered(lines)).toEqual([
      '[] button "Copy" near "https://files.example/a"',
      '[] button "Copy" near "Mirror https://files.example/a"',
      `[] clickable "${"a ".repeat(20)}https://files.example/a"`,
    ]);
  }, 60_000);

  it("lists what can be used, in frames and shadow DOM too, and leaves out what cannot be seen", async () => {
    const { refs, lines } = await look("/controls");
    expect(unnumbered(lines)).toEqual([
      '[] button "Save" testid=save',
      '[] button "Off" (disabled)',
      '[] link "Link bold text"',
      '[] clickable "More"',
      '[] clickable "By attribute"',
      '[] clickable "By cursor"',
      '[] link "Open"',
      '[] button "In shadow" (in shadow DOM)',
      '[] button "In frame" (in frame)',
      '[] textbox "Card in frame" (filled) (in frame)',
      '[] button "Edit" near "Ana Edit"',
      '[] button "Edit" near "Bo Edit"',
      '[] checkbox "Drawn tick" (not checked)',
      // A switch whose checkbox has no size: what is drawn for it is what can be clicked.
      "[] clickable (no name)",
      '[] button "Scrolled to"',
    ]);
    expect(refs.total).toBe(15);
    expect(refs).not.toHaveProperty("file");
    expect(refs).not.toHaveProperty("frames");
  }, 60_000);

  // On a page of its own: in a session the guard keeps one local site's page
  // from another's, and a test has only local ones.
  it("names the site of a frame from elsewhere, on the line and beside the list", async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(`${origin}/embeds`);
      const found = await takeRefs(page);
      const host = new URL(other).host;
      expect(unnumbered(refLines(found).split("\n"))).toEqual([
        `[] button "In frame" (in frame ${host})`,
        `[] textbox "Card in frame" (filled) (in frame ${host})`,
        '[] button "Here"',
      ]);
      expect(found.origins).toEqual([other]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("marks what is new on the page, not what was drawn again, and starts over on another page", async () => {
    expect((await look("/dialog")).lines.join()).not.toContain("*");
    await server.call("act", { session: "refs", steps: [{ type: "click", selector: "#open" }] });
    const { lines } = await look();
    expect(lines.filter((l) => l.startsWith("*")).map((l) => l.replace(/\[f?\d*e\d+\]/, "[]"))).toEqual(['*[] button "Confirm"']);
    expect(lines.join()).toContain('button "Keep"');
    // Looked at again, it is no longer new.
    expect((await look()).lines.join()).not.toContain("*");
    expect((await look("/form")).lines.join()).not.toContain("*");
  }, 60_000);

  it("gives the first 160 and the last 40 of more than 200, and all of them in a file for its owner only", async () => {
    const { refs, lines } = await look("/many");
    expect(refs.total).toBe(250);
    expect(lines).toHaveLength(201);
    expect(lines[160]).toBe("(50 more here, listed in the file)");
    expect(lines[200]).toContain('"b249"');
    const all = fs.readFileSync(refs.file!, "utf8");
    expect(all.match(/button "b\d+"/g)).toHaveLength(250);
    expect(all).toMatch(/<<<UNTRUSTED:/);
    if (process.platform !== "win32") expect(fs.statSync(refs.file!).mode & 0o777).toBe(0o600);
  }, 60_000);

  it("gives numbers a close-up can be of, as long as their control is there", async () => {
    const { lines } = await look("/dialog");
    const ref = /\[(f?\d*e\d+)\] button "Keep"/.exec(lines.join("\n"))![1]!;
    const zoomed = async (zoom: object) => (await server.call("see", { session: "refs", zoom })).json;
    expect(await zoomed({ ref })).toMatchObject({ status: "ok", zoom: { scale: 2 } });
    expect((await zoomed({ ref })).zoom).toEqual((await zoomed({ find: { role: "button", name: "Keep" } })).zoom);
    expect((await zoomed({ ref })).zoom).toEqual({ ...(await zoomed({ selector: "#kept" })).zoom, selector: undefined });

    // The page puts another button in its place.
    await server.call("act", { session: "refs", steps: [{ type: "click", selector: "#open" }] });
    expect(await zoomed({ ref })).toMatchObject({ status: "error", error_code: "ref_stale", error: expect.stringContaining("is not on this page now") });
    // The controls that fit are not listed: a result of see has no place for them.
    await look("/controls");
    const several = await zoomed({ find: { role: "button", name: "Edit" } });
    expect(several).toMatchObject({ status: "error", error: expect.stringMatching(/^2 elements are a button "Edit", so nothing was done\. Give a name/) });
  }, 60_000);

  it("needs a session, where the numbers stay good", async () => {
    const { isError, texts } = await server.call("see", { url: `${origin}/form`, refs: true });
    expect(isError).toBe(true);
    expect(texts.join()).toContain("`refs` needs a `session`");
  }, 60_000);
});
