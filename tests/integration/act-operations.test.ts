/**
 * The steps of `act` that hover, choose from a list, upload, drag, go back
 * and work in other tabs, and what a step tells of dialogs, new tabs and
 * downloads, with real Chromium. Each is tried once where it works and once
 * where it cannot. The last part uses the MCP server in dist/, so
 * `npm run build` first.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { act, type ActOptions, type ActResult, type ActStep } from "../../src/core/primitives/act.js";
import { startRealServer, type RealServer } from "../helpers/real-server.js";

const FREEZE = "const end = Date.now() + 4000; while (Date.now() < end);";

const PAGES: Record<string, string> = {
  "/hover": `<style>#menu { display: none } #open:hover + #menu { display: block }</style>
    <button id="open">Menu</button><div id="menu">Settings</div>
    <p class="many" onmouseover="out.textContent = 'first'">a</p><p class="many">b</p><p id="out"></p>`,
  "/select": `<select id="size"><option value="s">Small</option><option value="m">
      Medium
      size</option><option value="l" disabled>Large</option></select>
    <select id="tags" multiple><option>red</option><option>green</option><option>blue</option></select>
    <select id="late"><option>Loading</option></select>
    <select id="stubborn" onchange="this.value = 'a'"><option>a</option><option>b</option></select>
    <select id="frozen" onchange="${FREEZE}"><option>a</option><option>b</option></select>
    <div id="custom" role="combobox">Pick one</div>
    <p id="out"></p>
    <script>
      size.onchange = () => { out.textContent = "size=" + size.value; };
      setTimeout(() => { late.innerHTML = "<option>Hanoi</option><option>Da Nang</option>"; }, 800);
    </script>`,
  "/upload": `<input id="one" type="file"><input id="several" type="file" multiple>
    <input id="behind" type="file" style="display: none"><button id="choose" onclick="behind.click()">Choose a file</button>
    <button id="nothing">Nothing</button>
    <p id="out">none</p>
    <script>
      for (const input of document.querySelectorAll("input")) {
        input.onchange = async () => {
          const files = [...input.files];
          const texts = await Promise.all(files.map((f) => f.text()));
          out.textContent = input.id + " got " + files.map((f, i) => f.name + "=" + texts[i]).join(",");
        };
      }
    </script>`,
  "/drag": `<style>div { width: 80px; height: 80px; margin: 20px; background: #ccc }</style>
    <div id="card" draggable="true">Card</div><div id="done">Done</div>
    <p id="out">not moved</p><button id="after" onclick="out.textContent += ', clicked'">After</button>
    <script>
      done.ondragover = (e) => e.preventDefault();
      done.ondrop = (e) => { e.preventDefault(); out.textContent = "moved"; if (location.search === "?frozen") { ${FREEZE} } };
      if (location.search === "?covered") {
        const over = document.body.appendChild(document.createElement("div"));
        over.id = "over";
        over.style = "position: absolute; margin: 0; width: 120px; left: 0; top: " + done.offsetTop + "px";
      }
    </script>`,
  "/links": `<title>Links</title><h1>Links</h1>
    <a id="report" href="/report" target="_blank">Open report</a>
    <a id="slow" href="/slow-report" target="_blank">Slow report</a>
    <button id="gone" onclick="const tab = window.open('/half'); setTimeout(() => tab.close(), 150)">Gone</button>
    <a id="file" href="/export.csv">Export</a>
    <a id="file-tab" href="/export.csv" target="_blank">Export in a tab</a>
    <a id="next" href="/next">Next</a>
    <button id="hash" onclick="history.pushState({}, '', '#two')">Two</button>`,
  "/report": `<title>Report for May</title><h1>Report</h1><p id="total">Total 42</p>
    <script>console.error("report is old")</script><button id="close" onclick="window.close()">Close</button>`,
  "/slow-report": `<title>Slow report</title><h1>Slow report</h1>`,
  "/next": `<title>Next</title><h1>Next page</h1>`,
  "/dialogs": `<button id="del" onclick="out.textContent = confirm('Delete everything?') ? 'deleted' : 'kept'">Delete</button>
    <button id="ask" onclick="out.textContent = 'name=' + prompt('Your name?', 'nobody')">Ask</button>
    <button id="later" onclick="setTimeout(() => { out.textContent = confirm('Sure?') ? 'sure' : 'unsure' }, 400)">Later</button>
    <p id="out">none</p>`,
};

let server: http.Server;
let base: string;
let hits = 0;
let workspace: string;
let project: string;

beforeAll(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "act-operations-"));
  server = http.createServer((req, res) => {
    hits++;
    if (req.url === "/export.csv") {
      res.writeHead(200, { "content-type": "text/csv", "content-disposition": 'attachment; filename="sales-2026.csv"' });
      res.end("a,b\n1,2\n");
      return;
    }
    if (req.url === "/half") {
      // A page that never ends, so that its tab is closed while it is still coming.
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.write("<!doctype html><title>Half</title><p>The first half</p>");
      return;
    }
    const answer = (): void => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>${PAGES[(req.url ?? "").split("?")[0]!] ?? ""}`);
    };
    if (req.url === "/slow-report") setTimeout(answer, 1200);
    else answer();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(workspace, { recursive: true, force: true });
});

const run = (page: string, steps: ActStep[], opts: Partial<ActOptions> = {}): Promise<ActResult> =>
  act({ url: base + page, steps, artifactsRoot: workspace, timeoutMs: 5_000, ...opts });

const output = (r: ActResult, index = 0): Record<string, unknown> => r.steps[index]!.output as Record<string, unknown>;
const text = (r: ActResult): string => r.dom?.text_excerpt ?? "";
const failed = (r: ActResult, index = 0): string => {
  expect(r.steps[index]!.status).toBe("error");
  return r.steps[index]!.error!;
};

describe("hover", () => {
  it("opens what shows under the pointer, and says when it had to choose", async () => {
    const r = await run("/hover", [{ type: "hover", selector: "#open" }, { type: "screenshot" }]);
    expect(r.status).toBe("ok");
    expect(output(r)).toBeUndefined();
    expect(text(r)).toContain("Settings");
    const many = await run("/hover", [{ type: "hover", selector: ".many" }]);
    expect(output(many)).toEqual({ matched: 2, warning: "The selector matched 2 elements; only the first one was hovered over." });
    expect(text(many)).toContain("first");
  });

  it("fails when nothing matches", async () => {
    const r = await run("/hover", [{ type: "hover", selector: "#none", timeout_ms: 500 }]);
    expect(failed(r)).toContain("No element matches #none after 500 ms");
  });
});

describe("select", () => {
  it("chooses by label, value and place, and says what is chosen", async () => {
    const r = await run("/select", [
      { type: "select", selector: "#size", label: "Medium size" },
      { type: "select", selector: "#size", value: "s" },
      { type: "select", selector: "#size", index: 1 },
    ]);
    expect(r.status).toBe("ok");
    expect(r.steps.map((s) => s.output)).toEqual([{ selected: ["Medium size"] }, { selected: ["Small"] }, { selected: ["Medium size"] }]);
    expect(text(r)).toContain("size=m");
  });

  it("chooses several where the list takes several, and refuses where it does not", async () => {
    const r = await run("/select", [{ type: "select", selector: "#tags", label: ["red", "blue"] }]);
    expect(output(r)).toEqual({ selected: ["red", "blue"] });
    const one = await run("/select", [{ type: "select", selector: "#size", value: ["s", "m"] }]);
    expect(failed(one)).toBe("#size takes one option, and 2 were given. Nothing was chosen.");
  });

  it("waits for options that come later", async () => {
    const r = await run("/select", [{ type: "select", selector: "#late", label: "Da Nang" }], { waitFor: "load" });
    expect(output(r)).toEqual({ selected: ["Da Nang"] });
  });

  it("names the options there are when the asked one is not", async () => {
    const r = await run("/select", [{ type: "select", selector: "#size", label: "Huge" }]);
    expect(failed(r)).toBe('#size has no option with the label "Huge". The step\'s output has the options it has.');
    expect(output(r)).toEqual({ options: ["Small", "Medium size", "Large (disabled)"] });
    const off = await run("/select", [{ type: "select", selector: "#size", value: "l" }]);
    expect(failed(off)).toContain('The option with the value "l" in #size is disabled.');
  });

  it("sends the caller to a click for a list that is no <select>", async () => {
    const r = await run("/select", [{ type: "select", selector: "#custom", label: "One" }]);
    expect(failed(r)).toBe("#custom is a <div>, not a <select> list. Open it with a click step, then click the option you want.");
  });

  it("says when the page did not keep the choice", async () => {
    const r = await run("/select", [{ type: "select", selector: "#stubborn", label: "b" }]);
    expect(output(r)).toEqual({
      selected: ["a"],
      warning: "The page did not keep the choice: the list shows what is in `selected`.",
    });
  });

  it("does not ask for a second try when the page froze on the choice", async () => {
    const r = await run("/select", [{ type: "select", selector: "#frozen", label: "b", timeout_ms: 1_000 }]);
    expect(failed(r)).toContain("it may have taken effect");
    expect(r.error_code).toBe("timeout_maybe_applied");
  });
});

describe("upload", () => {
  beforeEach(() => {
    project = fs.realpathSync(fs.mkdtempSync(path.join(workspace, "project-")));
    fs.writeFileSync(path.join(project, "a.txt"), "alpha");
    fs.writeFileSync(path.join(project, "b.txt"), "beta");
    fs.writeFileSync(path.join(project, ".env"), "SECRET=1");
    fs.writeFileSync(path.join(workspace, "outside.txt"), "outside");
    vi.stubEnv("PIXELCHECK_UPLOAD_DIR", project);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("gives a field one file or several, and says which", async () => {
    const r = await run("/upload", [{ type: "upload", selector: "#one", files: ["a.txt"] }]);
    expect(output(r)).toEqual({ uploaded: [{ name: "a.txt", bytes: 5 }] });
    expect(text(r)).toContain("one got a.txt=alpha");
    const two = await run("/upload", [{ type: "upload", selector: "#several", files: ["a.txt", path.join(project, "b.txt")] }]);
    expect(text(two)).toContain("several got a.txt=alpha,b.txt=beta");
  });

  it("answers the button that asks for a file, and the hidden field behind it", async () => {
    const r = await run("/upload", [{ type: "upload", selector: "#choose", files: ["a.txt"] }]);
    expect(r.status).toBe("ok");
    expect(text(r)).toContain("behind got a.txt=alpha");
    const direct = await run("/upload", [{ type: "upload", selector: "#behind", files: ["b.txt"] }]);
    expect(text(direct)).toContain("behind got b.txt=beta");
  });

  it("sends nothing from outside the project, and no secret", async () => {
    const outside = path.join(workspace, "outside.txt");
    const names = [outside, "../outside.txt", ".env"];
    if (process.platform !== "win32") {
      fs.symlinkSync(outside, path.join(project, "link.txt"));
      names.push("link.txt");
    }
    const r = await run(
      "/upload",
      names.flatMap((name): ActStep[] => [
        { type: "upload", selector: "#one", files: [name] },
        { type: "upload", selector: "#several", files: ["a.txt", name] },
      ]),
      { stopOnError: false },
    );
    expect(r.steps.map((s) => s.status)).toEqual(r.steps.map(() => "error"));
    for (const step of r.steps) expect(step.error).toContain("was not uploaded");
    expect(text(r)).toContain("none");
    expect(text(r)).not.toContain("got");
  });

  it("says when the field takes one file, or is none", async () => {
    const r = await run("/upload", [{ type: "upload", selector: "#one", files: ["a.txt", "b.txt"] }]);
    expect(failed(r)).toBe("#one takes one file, and 2 were given. No file was sent to the page.");
    const none = await run("/upload", [{ type: "upload", selector: "#nothing", files: ["a.txt"], timeout_ms: 1_000 }]);
    expect(failed(none)).toContain("#nothing is not a file field, and a click on it asked for no file");
    expect(text(none)).toContain("none");
  });
});

describe("drag", () => {
  it("drops one element on another", async () => {
    const r = await run("/drag", [{ type: "drag", from: "#card", to: "#done" }]);
    expect(r.status).toBe("ok");
    expect(text(r)).toContain("moved");
    expect(text(r)).not.toContain("not moved");
  });

  it("names the element in the way, and does not ask for a second try when the drop froze the page", async () => {
    const covered = await run("/drag?covered", [{ type: "drag", from: "#card", to: "#done", timeout_ms: 1_000 }]);
    expect(failed(covered)).toMatch(/^Drag on #done did not happen: <div id="over"><\/div> is covering it\./);
    expect(covered.error_code).toBe("covered");
    const frozen = await run("/drag?frozen", [{ type: "drag", from: "#card", to: "#done", timeout_ms: 1_000 }]);
    expect(failed(frozen)).toContain("it may have taken effect");
    expect(frozen.error_code).toBe("timeout_maybe_applied");
  });

  it("does not begin without a place to drop, and leaves the pointer free", async () => {
    const r = await run(
      "/drag",
      [
        { type: "drag", from: "#card", to: "#nowhere", timeout_ms: 700 },
        { type: "click", selector: "#after" },
      ],
      { stopOnError: false },
    );
    expect(failed(r)).toContain("No element matches #nowhere after");
    expect(text(r)).toContain("not moved, clicked");
  });
});

describe("back", () => {
  it("goes to the page before, also within one document", async () => {
    const r = await run("/links", [{ type: "click", selector: "#next" }, { type: "back" }]);
    expect(r.status).toBe("ok");
    expect(r.steps[1]!.navigated_to).toBe(`${base}/links`);
    expect(r.title).toBe("Links");
    const within = await run("/links", [{ type: "click", selector: "#hash" }, { type: "back" }]);
    expect(within.status).toBe("ok");
    expect(within.url_final).toBe(`${base}/links`);
  });

  it("fails on the first page, and stays there", async () => {
    const r = await run("/links", [{ type: "back" }]);
    expect(failed(r)).toBe("There is no earlier page to go back to in this tab. Open an address with a goto step instead.");
    expect(r.url_final).toBe(`${base}/links`);
  });
});

describe("tabs", () => {
  it("a click that opens a tab says so, and the steps go on where they were", async () => {
    const r = await run("/links", [{ type: "click", selector: "#report" }]);
    expect(r.status).toBe("ok");
    expect(output(r)).toEqual({
      opened_tabs: [{ index: 1, title: "Report for May", url: `${base}/report` }],
      warning:
        'A new tab opened. The steps go on in the tab they were in; to work in the new one, use a tab step with do: "switch" and index: 1.',
    });
    expect(r.title).toBe("Links");
    expect(r.steps[0]!.navigated_to).toBeUndefined();
  });

  it("waits for a tab whose address answers late", async () => {
    const r = await run("/links", [{ type: "click", selector: "#slow" }, { type: "wait", ms: 1 }]);
    expect(output(r).opened_tabs).toEqual([{ index: 1, title: "Slow report", url: `${base}/slow-report` }]);
    expect(output(r, 1)).toBeUndefined();
  });

  it("does not go on waiting for a tab that was closed while its page was coming", async () => {
    const asked = hits;
    const began = performance.now();
    const r = await run("/links", [{ type: "click", selector: "#gone" }, { type: "wait", ms: 1 }, { type: "wait", ms: 1 }, { type: "wait", ms: 1 }]);
    const took = performance.now() - began;
    expect(r.status).toBe("ok");
    expect(hits - asked).toBeGreaterThanOrEqual(2); // the page, and the tab it opened
    expect(r.steps.map((s) => s.output)).toEqual([undefined, undefined, undefined, undefined]);
    // Waiting its full 3 s after each step, the call takes over 12 s.
    expect(took).toBeLessThan(8_000);
  });

  it("after a switch the steps, the page fields and the console are the new tab's", async () => {
    const r = await run("/links", [
      { type: "click", selector: "#report" },
      { type: "tab", do: "switch", index: 1 },
      { type: "wait_for", selector: "#total" },
    ]);
    expect(r.status).toBe("ok");
    expect(output(r, 1)).toEqual({
      tabs: [
        { index: 0, title: "Links", url: `${base}/links` },
        { index: 1, title: "Report for May", url: `${base}/report`, current: true },
      ],
    });
    expect(r.title).toBe("Report for May");
    expect(r.url_final).toBe(`${base}/report`);
    expect(text(r)).toContain("Total 42");
    expect(r.console?.errors.map((e) => e.text)).toEqual(["report is old"]);
  });

  it("closing the tab in use goes back to the one that opened it", async () => {
    const steps: ActStep[] = [
      { type: "click", selector: "#report" },
      { type: "tab", do: "switch", index: 1 },
    ];
    const r = await run("/links", [...steps, { type: "tab", do: "close" }]);
    expect(output(r, 2)).toEqual({ tabs: [{ index: 0, title: "Links", url: `${base}/links`, current: true }] });
    expect(r.title).toBe("Links");
    // And when the page closes itself.
    const itself = await run("/links", [...steps, { type: "click", selector: "#close" }]);
    expect(itself.status).toBe("ok");
    expect(output(itself, 2)).toEqual({ warning: "The tab the steps were in was closed. They go on in tab 0." });
    expect(itself.title).toBe("Links");
  });

  it("there is no tab with that number, and the last one is not closed", async () => {
    const r = await run("/links", [{ type: "tab", do: "switch", index: 3 }, { type: "tab", do: "close" }], { stopOnError: false });
    expect(failed(r)).toBe('There is no tab 3. There is one tab open, number 0. A tab step with do: "list" lists them.');
    expect(failed(r, 1)).toContain("This is the only tab");
    expect(r.title).toBe("Links");
  });
});

describe("through the MCP server", () => {
  let mcp: RealServer;
  beforeAll(async () => {
    const files = path.join(workspace, "mcp-project");
    fs.mkdirSync(files);
    fs.writeFileSync(path.join(files, "a.txt"), "alpha");
    mcp = await startRealServer(fs.mkdtempSync(path.join(workspace, "home-")), { PIXELCHECK_UPLOAD_DIR: files });
  });
  afterAll(() => mcp?.close());

  it("a session stays in the tab a call switched to", async () => {
    const session = "two-tabs";
    const first = await mcp.call("act", {
      session,
      url: `${base}/links`,
      steps: [{ type: "click", selector: "#report" }, { type: "tab", do: "switch", index: 1 }],
    });
    expect(first.json).toMatchObject({ status: "ok", url_final: `${base}/report` });
    expect(first.json.steps[0].output.opened_tabs[0].title).toMatch(/^<<<UNTRUSTED:.*>>>Report for May<<<END:/);
    const second = await mcp.call("see", { session });
    expect(second.json.url_final).toBe(`${base}/report`);
    const third = await mcp.call("act", { session, steps: [{ type: "tab", do: "close" }] });
    expect(third.json).toMatchObject({ status: "ok", url_final: `${base}/links` });
    const fourth = await mcp.call("see", { session });
    expect(fourth.json.url_final).toBe(`${base}/links`);
  });

  it("a file that may not be uploaded stops the call before anything is opened", async () => {
    const before = hits;
    const r = await mcp.call("act", {
      url: `${base}/upload`,
      steps: [{ type: "upload", selector: "#one", files: ["a.txt"] }, { type: "upload", selector: "#one", files: ["../../secret.txt"] }],
    });
    expect(r.isError).toBe(true);
    expect(r.texts[0]).toContain('"../../secret.txt" was not uploaded');
    expect(hits).toBe(before);
    const ok = await mcp.call("act", { url: `${base}/upload`, steps: [{ type: "upload", selector: "#one", files: ["a.txt"] }] });
    expect(ok.json.steps[0].output).toEqual({ uploaded: [{ name: "a.txt", bytes: 5 }] });
  });
});

describe("a download", () => {
  it.each(["#file", "#file-tab"])("%s: is told by its name, and nothing is saved", async (selector) => {
    const r = await run("/links", [{ type: "click", selector }]);
    expect(r.status).toBe("ok");
    expect(output(r)).toEqual({
      downloads: ["sales-2026.csv"],
      warning: "The page started a download; PixelCheck did not save the file.",
    });
    expect(r.title).toBe("Links");
    expect(fs.readdirSync(r.artifacts_dir).filter((name) => !name.startsWith("screenshot.png"))).toEqual([]);
  });

  it("an address that is a file is said to be one", async () => {
    const r = await run("/export.csv", []);
    expect(r.status).toBe("error");
    expect(r.error).toContain(`${base}/export.csv is a file to download, not a page, and PixelCheck saves no files.`);
  });
});

describe("dialogs", () => {
  it("are accepted when the step says so, and for that step alone", async () => {
    const r = await run("/dialogs", [
      { type: "click", selector: "#del", on_dialog: "accept" },
      { type: "screenshot" },
      { type: "click", selector: "#del" },
    ]);
    expect(output(r)).toEqual({
      dialogs: [{ type: "confirm", message: "Delete everything?", answer: "accepted" }],
      warning: "The page opened a confirm() dialog, which was accepted, as on_dialog says.",
    });
    expect(output(r, 2).dialogs).toEqual([{ type: "confirm", message: "Delete everything?", answer: "dismissed" }]);
    expect(text(r)).toContain("kept");
    const once = await run("/dialogs", [{ type: "click", selector: "#del", on_dialog: "accept" }]);
    expect(text(once)).toContain("deleted");
  });

  it("a prompt gets the text, or what the page put in it", async () => {
    const r = await run("/dialogs", [{ type: "click", selector: "#ask", on_dialog: "accept", prompt_text: "Ana" }]);
    expect(text(r)).toContain("name=Ana");
    expect(output(r).warning).toBe("The page opened a prompt() dialog, which was accepted with prompt_text, as on_dialog says.");
    const own = await run("/dialogs", [{ type: "click", selector: "#ask", on_dialog: "accept" }]);
    expect(text(own)).toContain("name=nobody");
    const no = await run("/dialogs", [{ type: "click", selector: "#ask", on_dialog: "dismiss" }]);
    expect(text(no)).toContain("name=null");
  });

  it("one that opens a moment later is still the step's, and none at all is said", async () => {
    const r = await run("/dialogs", [{ type: "click", selector: "#later", on_dialog: "accept" }, { type: "wait", ms: 1 }]);
    expect(output(r).dialogs).toEqual([{ type: "confirm", message: "Sure?", answer: "accepted" }]);
    expect(text(r)).toContain("sure");
    const none = await run("/dialogs", [{ type: "hover", selector: "#del", on_dialog: "accept" }]);
    expect(none.status).toBe("ok");
    expect(output(none)).toEqual({ warning: "No dialog opened during this step, so on_dialog had nothing to answer." });
  });
});
