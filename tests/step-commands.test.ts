/** What each step command asks of which tool, what it prints, and its exit code. */
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Outcome } from "../src/daemon/client.js";

const { callDaemon, otherProjects, stopDaemons } = vi.hoisted(() => ({ callDaemon: vi.fn(), otherProjects: vi.fn(), stopDaemons: vi.fn() }));
vi.mock("../src/daemon/client.js", async (original) => ({ ...(await original<object>()), callDaemon, otherProjects, stopDaemons }));

import { addStepCommands, element, exitCodeOf, UsageError, viewport } from "../src/commands/step.js";
import { DaemonError } from "../src/daemon/client.js";
import { projectRoot } from "../src/daemon/place.js";
import { ALL_TOOLS } from "../src/mcp/server.js";
import { argProblems, argRefusal } from "../src/mcp/arg-check.js";

let out: string[];
let err: string[];
let stdin: string;

const replies = (text: string, isError = false): Outcome => ({ reply: { content: [{ type: "text", text }], ...(isError ? { isError } : {}) }, lost: false });

beforeEach(() => {
  out = [];
  err = [];
  stdin = "";
  callDaemon.mockReset().mockResolvedValue(replies('{"status":"ok"}'));
  otherProjects.mockReset().mockResolvedValue([]);
  stopDaemons.mockReset().mockResolvedValue({ closed: [], unsure: [] });
  vi.stubEnv("PIXELCHECK_SESSION", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

/** Give a command. Returns its exit code. */
async function give(...args: string[]): Promise<number | string | undefined> {
  const program = new Command().exitOverride();
  addStepCommands(program, { out: (t) => out.push(t), err: (t) => err.push(t), stdin: async () => stdin, cwd: process.cwd() });
  process.exitCode = undefined;
  await program.parseAsync(args, { from: "user" });
  return process.exitCode;
}

/** The call a command makes: the tool, its arguments, and whether a browser is opened for it. */
async function callOf(...args: string[]): Promise<[string, Record<string, any>, boolean]> {
  await give(...args);
  const [, tool, given, { start }] = callDaemon.mock.lastCall!;
  return [tool, given, start];
}

describe("an element", () => {
  it.each([
    ["e8", { ref: "e8" }],
    ["[f2e8]", { ref: "[f2e8]" }],
    ['button "Save"', { find: { role: "button", name: "Save" } }],
    ['link "Say \\"hi\\""', { find: { role: "link", name: 'Say \\"hi\\"' } }],
    ["#save", { selector: "#save" }],
    ["button", { selector: "button" }],
    ["form button", { selector: "form button" }],
    ["my-card", { selector: "my-card" }],
    [" .a > b ", { selector: ".a > b" }],
  ])("%s", (given, expected) => expect(element(given)).toEqual(expected));

  it.each(["Sign in", "Save", "", "Speichern und schlie\u00dfen", "e 8"])("is not %j", (given) => expect(() => element(given)).toThrow(UsageError));
});

describe("the call of a command", () => {
  const step = (args: Record<string, any>): unknown => args.steps[0];

  it("open", async () => {
    expect(await callOf("open", "http://localhost:3000")).toEqual(["see", { url: "http://localhost:3000", session: "default", refs: true }, true]);
    const all = await callOf(
      ..."open http://a.test --headed --browser firefox --viewport 390x844 --persona ana --locale vi-VN --timezone Asia/Tokyo --site a.test --site b.test --profile p --no-refs --full-page --wait-for #x --timeout 500 --session two".split(" "),
    );
    expect(all[1]).toEqual({
      url: "http://a.test", session: "two", refs: false, headless: false, browser: "firefox", viewport_width: 390, viewport_height: 844,
      persona: "ana", locale: "vi-VN", timezone: "Asia/Tokyo", sites: ["a.test", "b.test"], profile: "p", full_page: true, wait_for: "#x", timeout_ms: 500,
    });
  });

  it("see goes on with the page that is open, and a close-up has no list", async () => {
    expect(await callOf("see", "--goal", "Is it red?")).toEqual(["see", { session: "default", refs: true, goal: "Is it red?" }, false]);
    expect((await callOf("see", "--zoom", ".price"))[1]).toEqual({ session: "default", zoom: { selector: ".price" } });
  });

  it("a close-up is of an element named as in the other commands", async () => {
    expect((await callOf("see", "--zoom", "e8"))[1].zoom).toEqual({ ref: "e8" });
    expect((await callOf("see", "--zoom", 'heading "Total"'))[1].zoom).toEqual({ find: { role: "heading", name: "Total" } });
  });

  it("the screenshot is of the whole page unless told not to be, and the help says so", async () => {
    for (const command of [["see"], ["open", "http://a.test"]]) {
      expect((await callOf(...command))[1]).not.toHaveProperty("full_page");
      expect((await callOf(...command, "--full-page"))[1].full_page).toBe(true);
      expect((await callOf(...command, "--no-full-page"))[1].full_page).toBe(false);
      const program = new Command();
      addStepCommands(program, { out: vi.fn(), err: vi.fn(), stdin: async () => "", cwd: process.cwd() });
      const said = program.commands.find((c) => c.name() === command[0])!.helpInformation();
      expect(said).toMatch(/--no-full-page +A screenshot of only the part in view/);
      expect(said).not.toMatch(/ --full-page/);
    }
  });

  it.each([
    [["click", "e3"], { type: "click", ref: "e3" }],
    [["click", "e3", "--on-dialog", "accept", "--prompt-text", "x"], { type: "click", ref: "e3", on_dialog: "accept", prompt_text: "x" }],
    [["fill", "#a", ""], { type: "fill", selector: "#a", value: "" }],
    [["fill", "e3", "--secret", "shop"], { type: "fill_secret", ref: "e3", secret: "shop", field: "password" }],
    [["fill", "e3", "--secret", "shop", "--username"], { type: "fill_secret", ref: "e3", secret: "shop", field: "username" }],
    [["select", "e3", "One"], { type: "select", ref: "e3", label: "One" }],
    [["select", "e3", "One", "Two"], { type: "select", ref: "e3", label: ["One", "Two"] }],
    [["press", "Enter"], { type: "press", key: "Enter" }],
    [["press", "Enter", "e3"], { type: "press", key: "Enter", ref: "e3" }],
    [["hover", "e3"], { type: "hover", ref: "e3" }],
    [["upload", "e3", "package.json"], { type: "upload", ref: "e3", files: [expect.stringMatching(/^(?:\/|[A-Z]:\\).*package\.json$/)] }],
    [["scroll"], { type: "scroll" }],
    [["scroll", "--by", "-200"], { type: "scroll", delta_y: -200 }],
    [["scroll", "e3", "--to-bottom"], { type: "scroll", ref: "e3", to_bottom: true }],
    [["wait", "500"], { type: "wait", ms: 500 }],
    [["wait", "#a", "--state", "hidden"], { type: "wait_for", selector: "#a", state: "hidden" }],
    [["back"], { type: "back" }],
    [["tab"], { type: "tab", do: "list" }],
    [["tab", "1"], { type: "tab", do: "switch", index: 1 }],
    [["tab", "1", "--close"], { type: "tab", do: "close", index: 1 }],
    [["tab", "--close"], { type: "tab", do: "close" }],
  ])("%j", async (args, expected) => {
    const [tool, given, start] = await callOf(...args);
    expect([tool, given.session, step(given), start]).toEqual(["act", "default", expected, false]);
  });

  it("act takes steps as an argument or on standard input, and opens a page only with an address", async () => {
    expect(await callOf("act", '[{"type":"back"}]')).toEqual(["act", { session: "default", steps: [{ type: "back" }] }, false]);
    stdin = '[{"type":"back"}]';
    expect(await callOf("act", "-", "--url", "http://a.test")).toEqual(["act", { session: "default", url: "http://a.test", steps: [{ type: "back" }] }, true]);
  });

  it("call passes on exactly what it is given", async () => {
    expect(await callOf("call", "judge", '{"url":"http://a.test"}')).toEqual(["judge", { url: "http://a.test" }, true]);
    expect(await callOf("call", "list_personas")).toEqual(["list_personas", {}, true]);
  });

  it("sessions and close", async () => {
    expect(await callOf("sessions")).toEqual(["session", { action: "list" }, false]);
    expect(await callOf("close", "--session", "two")).toEqual(["session", { action: "close", session: "two" }, false]);
  });

  it("uses the session of the environment", async () => {
    vi.stubEnv("PIXELCHECK_SESSION", "mine");
    expect((await callOf("see"))[1].session).toBe("mine");
    expect((await callOf("see", "--session", "other"))[1].session).toBe("other");
  });

  it("is one the tool accepts", async () => {
    const commands = [
      "open http://a.test --headed --browser webkit --viewport 390x844 --persona ana --locale vi-VN --timezone Asia/Tokyo --site a.test --profile p --full-page --wait-for #x --timeout 500 --goal x",
      "see --zoom #a", "see --zoom e8", "see --no-full-page", "click e3 --on-dialog accept --prompt-text x --timeout 5", "fill e3 x", "fill e3 --secret shop --username", "select e3 a b", "press Enter e3", "hover e3", "upload e3 a.png",
      "scroll e3 --by 5", "wait 5", "wait #a --state hidden", "back", "tab 1", "sessions", "close",
    ];
    for (const command of commands) {
      const [name, args] = await callOf(...command.split(" "));
      const tool = ALL_TOOLS.find((t) => t.name === name)!;
      expect([command, argProblems(tool, args), argRefusal(tool, args)]).toEqual([command, [], null]);
    }
  });
});

describe("a command that is wrong", () => {
  it.each([
    [["wait", "e3"], /CSS selector, or milliseconds/],
    [["see", "--zoom", "Total sum"], /names no element/],
    [["click", "Sign in"], /names no element/],
    [["fill", "e3"], /a text, or --secret/],
    [["fill", "e3", "x", "--secret", "shop"], /a text, or --secret/],
    [["fill", "e3", "x", "--username"], /goes with --secret/],
    [["open", "http://a.test", "--viewport", "390"], /such as 390x844/],
    [["scroll", "--by", "far"], /--by takes a number/],
    [["act", "nope"], /This is not JSON/],
    [["call", "see", "[1]"], /JSON object/],
  ])("%j does nothing and exits with 2", async (args, says) => {
    expect(await give(...args)).toBe(2);
    expect(err.join()).toMatch(says);
    expect([out, callDaemon.mock.calls]).toEqual([[], []]);
  });
});

describe("what is printed", () => {
  it("is the tool's reply as it is", async () => {
    callDaemon.mockResolvedValue({ reply: { content: [{ type: "text", text: '{"a":1}' }, { type: "image", data: "xx", mimeType: "image/png" }, { type: "text", text: "Note." }] }, lost: false });
    expect(await give("see")).toBe(0);
    expect(out).toEqual(['{"a":1}\nAn image was left out. It is in the file the reply names.\nNote.']);
  });

  it("is one object with --json", async () => {
    callDaemon.mockResolvedValue({ reply: { content: [{ type: "text", text: '{"a":1}' }, { type: "text", text: "Note." }] }, lost: false });
    await give("see", "--json");
    expect(JSON.parse(out[0]!)).toEqual({ ok: true, exit_code: 0, result: { a: 1 }, notes: ["Note."] });
    callDaemon.mockResolvedValue(replies("see failed: no", true));
    await give("see", "--json");
    expect(JSON.parse(out[1]!)).toEqual({ ok: false, exit_code: 1, result: null, notes: ["see failed: no"] });
  });

  it("names the command that opens a page, where the tool says to pass an address", async () => {
    callDaemon.mockResolvedValue(replies("see failed: Session default has no page open now. Pass url to open one.", true));
    expect(await give("see")).toBe(1);
    expect(out[0]).toMatch(/\nAs a command: pixelcheck open <url>$/);
  });

  it("says that nothing is open, or what became of it", async () => {
    callDaemon.mockResolvedValue({ reply: null, lost: false });
    expect(await give("click", "e3")).toBe(1);
    expect(err[0]).toBe("No page is open. Open one first: pixelcheck open <url>");
    expect([await give("sessions"), out[0]]).toEqual([0, "No browser is open."]);
    callDaemon.mockResolvedValue({ reply: null, lost: true });
    expect(await give("click", "e3", "--json")).toBe(1);
    expect(JSON.parse(out[1]!)).toMatchObject({ ok: false, exit_code: 1, notes: [expect.stringMatching(/crashed or was killed/)] });
  });

  it("says which project it looked in, when PixelCheck runs for another one", async () => {
    callDaemon.mockResolvedValue({ reply: null, lost: false });
    otherProjects.mockResolvedValue(["/a", "/b"]);
    expect(await give("click", "e3")).toBe(1);
    expect(err[0]).toBe(
      `No page is open. Open one first: pixelcheck open <url>\nEach project has browsers of its own, and this is ${projectRoot()}. PixelCheck also runs for /a, /b: for a page opened there, give the command there.`,
    );
    expect([await give("sessions"), out[0]]).toEqual([0, expect.stringMatching(/^No browser is open\.\nEach project .* \/a, \/b:/)]);
  });

  it("says when the background program cannot do it, with its code", async () => {
    callDaemon.mockRejectedValue(new DaemonError("version_mismatch", "Two versions."));
    expect(await give("see")).toBe(2);
    expect(err).toEqual(["version_mismatch: Two versions."]);
    await give("see", "--json");
    expect(JSON.parse(out[0]!)).toMatchObject({ ok: false, exit_code: 2, error_code: "version_mismatch" });
  });

  it("does not hide an error nobody expected", async () => {
    callDaemon.mockRejectedValue(new TypeError("x is not a function"));
    await expect(give("see")).rejects.toThrow("x is not a function");
  });

  it("of close --all names the projects", async () => {
    expect([await give("close", "--all"), out[0]]).toEqual([0, "No browser is open."]);
    stopDaemons.mockResolvedValue({ closed: ["/a", "/b"], unsure: [] });
    await give("close", "--all");
    expect(out[1]).toBe("Closed the browsers of /a, /b.");
    stopDaemons.mockResolvedValue({ closed: ["/a"], unsure: ["/b"] });
    expect(await give("close", "--all")).toBe(1);
    expect(err[0]).toBe("Closed the browsers of /a. The background program of /b did not answer, and whether it still runs could not be told, so it was left alone. Run this command again.");
  });

  it("of tools is a line for each, or what one takes", async () => {
    expect(await give("tools")).toBe(0);
    const lines = out[0]!.split("\n");
    expect(lines).toHaveLength(ALL_TOOLS.length);
    // The first sentence of what it does, whole.
    expect(lines.filter((line) => !line.endsWith("."))).toEqual([]);
    await give("tools", "see");
    expect(out[1]).toContain('"wait_for"');
    expect(await give("tools", "sea")).toBe(2);
    expect(err[0]).toMatch(/^There is no tool "sea"\. The tools are: /);
  });
});

describe("what a tool advises", () => {
  const advice = async (text: string): Promise<string> => {
    callDaemon.mockResolvedValue(replies(text, true));
    await give("see");
    return out.pop()!;
  };

  it("is said for a shell: a variable, a command or an option, and no server to restart", async () => {
    const blocked = "see failed: Unsafe URL blocked: http://10.0.0.5/\nTo allow it, set PIXELCHECK_ALLOW_PRIVATE=1 in the PixelCheck MCP server's environment, then restart the MCP client (or the server) so the setting takes effect; this allows every private network.";
    expect(await advice(blocked)).toBe(
      "see failed: Unsafe URL blocked: http://10.0.0.5/\nTo allow it, set PIXELCHECK_ALLOW_PRIVATE=1 in the environment or the project's .env file; this allows every private network.",
    );
    for (const [said, shell] of [
      ["The browser is not installed. Call the doctor tool with fix: true (or run `pixelcheck install` in a terminal), then retry.", "The browser is not installed. Run `pixelcheck install`, then retry."],
      ["Call the doctor tool with fix: true, or run `pixelcheck install` in a terminal, then retry.", "Run `pixelcheck install`, then retry."],
      ["Retry once; if it happens again, call the doctor tool.", "Retry once; if it happens again, run `pixelcheck doctor`."],
      ["ANTHROPIC_API_KEY is not set. Set it where PixelCheck runs (for MCP, the server's env in the client config), then retry.", "ANTHROPIC_API_KEY is not set. Set it in the environment or the project's .env file, then retry."],
      ["Set a valid key and restart PixelCheck; retrying", "Set a valid key; retrying"],
      ['Do what shows it first, or wait with state: "attached".', "Do what shows it first, or wait with --state attached."],
      ["if the element appears later, add a wait_for step first.", "if the element appears later, run `pixelcheck wait <selector>` first."],
      ['Retry with a larger timeout_ms; if the page keeps loading in the background, set wait_for to "domcontentloaded".', "Retry with a larger --timeout; if the page keeps loading in the background, pass --wait-for domcontentloaded."],
    ] as const) {
      expect(await advice(said), said).toBe(shell);
    }
  });

  it("is put in those words in the result too, where the text of the page stays as it is", async () => {
    const page = "Raise timeout_ms in the PixelCheck MCP server's environment. Call the doctor tool.";
    const result = { error: "step 0 (wait_for): raise timeout_ms.", steps: [{ error: "raise timeout_ms." }], title: page, dom: { text_excerpt: page } };
    expect(JSON.parse(await advice(JSON.stringify(result)))).toEqual({ ...result, error: "step 0 (wait_for): raise --timeout.", steps: [{ error: "raise --timeout." }] });
  });

  it("names the command for a page that did not load offline", async () => {
    expect(await advice('{"error":"Could not open http://shop.example/: the browser is offline as asked, so the site is not the cause. `offline: false` ends that."}')).toContain(
      `As a command: pixelcheck call see '{"session":"default","url":"<url>","offline":false}'`,
    );
    // Opening another address would fail as well.
    expect(await advice('{"error":"There is no page to go on with. Pass url to open one, and `offline: false`: the session is offline."}')).not.toContain("pixelcheck open");
  });

  it("names the command for a step that needs a browser of its own", async () => {
    expect(await advice("act failed: steps[0] does not work in a session: it needs a browser of its own. Nothing was run.")).toMatch(
      /\nAs a command: pixelcheck call act '\{"url":"<url>","steps":\[…\]\}'$/,
    );
  });
});

describe("the exit code", () => {
  const code = (text: string, isError = true): number => exitCodeOf({ content: [{ type: "text", text }], isError });

  it("is 1 when the page did not do as it should", () => {
    expect(code('{"error":"step 0 (click): No element matches #a"}')).toBe(1);
    expect(code("see failed: session_busy: Session default is in use.")).toBe(1);
  });

  it("is 2 when the call or the machine is at fault", () => {
    expect(code("session was not run: its arguments do not match its input schema. Fix them.")).toBe(2);
    expect(code("act failed: steps[0]: give one of selector, ref and find")).toBe(2);
    expect(code("see failed: Invalid arguments: zoom needs either")).toBe(2);
    expect(code("unknown tool: sees")).toBe(2);
    expect(code("see failed: The browser is not installed. Call the doctor tool")).toBe(2);
    expect(code("see failed: The browser cannot start: this system lacks libraries")).toBe(2);
  });

  it("is 0 for a reply that is no error, whatever it says", () => {
    expect(code("unknown tool: x", false)).toBe(0);
  });
});

it("a viewport", () => {
  expect(viewport("390x844")).toEqual({ viewport_width: 390, viewport_height: 844 });
  expect(() => viewport("390")).toThrow(UsageError);
});
