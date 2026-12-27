/**
 * The scenario recorder extension as Chrome runs it: its own files, with a
 * page and a browser that are stand-ins. What someone types, the tokens in
 * an address and long page texts must not get into the browser's storage or
 * into the scenario file, and the copy of the rules that is unit-tested
 * (src/recorder-core.ts) must write the same steps.
 */
import * as fs from "node:fs";
import * as vm from "node:vm";

import { beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { compileScenario, deriveSelector, dedupeConsecutive, type RecordedAction } from "../extensions/scenario-recorder/src/recorder-core.js";

const DIR = new URL("../extensions/scenario-recorder/", import.meta.url);
const source = (file: string): string => fs.readFileSync(new URL(file, DIR), "utf-8");
const manifest = JSON.parse(source("manifest.json")) as { background: { service_worker: string }; content_scripts: Array<{ js: string[] }> };

/** The time of every action. It holds digits that a test types, as any time can. */
const NOW = 1_798_342_426_261;

const LONG = "A very long text about somebody's account, ".repeat(5);

type Listener = (event: object) => void;
type Stored = Record<string, unknown>;

/** Chrome's storage and messages, shared by the extension's parts. */
function browser(): { chrome: object; stored: Stored; navigated: (url: string) => Promise<void> } {
  const stored: Stored = {};
  const changed: Array<(changes: object, area: string) => void> = [];
  const onMessage: Array<(msg: object, sender: object, reply: (r: unknown) => void) => unknown> = [];
  const onCommitted: Array<(details: object) => Promise<void>> = [];
  const chrome = {
    storage: {
      local: {
        get: async (keys: string[]) => Object.fromEntries(keys.filter((k) => k in stored).map((k) => [k, structuredClone(stored[k])])),
        set: async (values: Stored) => {
          const changes = Object.fromEntries(Object.entries(values).map(([k, newValue]) => [k, { newValue }]));
          Object.assign(stored, structuredClone(values));
          for (const listener of changed) listener(changes, "local");
        },
      },
      onChanged: { addListener: (l: (typeof changed)[number]) => changed.push(l) },
    },
    runtime: {
      sendMessage: (msg: object) => new Promise((resolve) => onMessage.forEach((l) => l(msg, {}, resolve))),
      onMessage: { addListener: (l: (typeof onMessage)[number]) => onMessage.push(l) },
    },
    webNavigation: { onCommitted: { addListener: (l: (typeof onCommitted)[number]) => onCommitted.push(l) } },
  };
  return {
    chrome,
    stored,
    navigated: async (url) => {
      for (const listener of onCommitted) await listener({ frameId: 0, url });
    },
  };
}

interface FakeElement {
  tagName: string;
  type?: string;
  id?: string;
  value?: string;
  textContent?: string;
  isContentEditable?: boolean;
  attributes?: Record<string, string>;
}

const element = (el: FakeElement): object => ({ id: "", ...el, getAttribute: (name: string) => el.attributes?.[name] ?? null });

/** Run scripts one after another in one page. A module's `import` of a file of the extension runs that file. */
function load(files: readonly string[], globals: object): vm.Context {
  const context = vm.createContext({ URL, console, setTimeout, Blob, Date: { now: () => NOW }, ...globals });
  for (const file of files) {
    const code = source(file).replace(/^import "\.\/([\w.-]+)";$/gm, (_all, name: string) => {
      vm.runInContext(source(name), context, { filename: name });
      return "";
    });
    vm.runInContext(code, context, { filename: file });
  }
  return context;
}

let extension: ReturnType<typeof browser>;
let page: Record<string, Listener>;
let location: { href: string };

const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
const act = async (event: "click" | "change" | "submit", el: FakeElement): Promise<void> => {
  page[event]!({ target: element(el) });
  await settled();
};

beforeEach(async () => {
  extension = browser();
  page = {};
  location = { href: "https://shop.example/login" };
  load([manifest.background.service_worker], { chrome: extension.chrome });
  load(manifest.content_scripts[0]!.js, {
    chrome: extension.chrome,
    location,
    document: { addEventListener: (name: string, l: Listener) => (page[name] = l), removeEventListener: () => undefined },
  });
  await (extension.chrome as { runtime: { sendMessage: (m: object) => Promise<unknown> } }).runtime.sendMessage({ type: "toggle", on: true });
  await settled();
});

/** The scenario file the popup writes. */
async function exported(): Promise<string> {
  const elements: Record<string, { value: string; textContent: string; onclick?: () => Promise<void>; click?: () => void }> = {};
  const byId = (id: string): object => (elements[id] ??= { value: { scenarioId: "s", goal: "Sign in", personaId: "us" }[id] ?? "", textContent: "" });
  const scripts = [...source("popup.html").matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]!);
  load(scripts, {
    chrome: extension.chrome,
    navigator: { clipboard: { writeText: async () => undefined } },
    document: { getElementById: byId, createElement: () => ({ click: () => undefined }) },
  });
  await elements.btnCopy!.onclick!();
  return elements.preview!.textContent;
}

/** All that is stored, but for the time of each action. */
const storedText = (): string =>
  JSON.stringify(extension.stored, (key, value: unknown) => (key === "timestamp" && value === NOW ? undefined : value));

const actions = (): RecordedAction[] => extension.stored.__AV_ACTIONS__ as RecordedAction[];

describe("the scenario recorder extension", () => {
  it("never keeps what was typed, not even in the browser", async () => {
    await act("change", { tagName: "INPUT", type: "email", value: "alice@example.com", attributes: { "aria-label": "Email" } });
    await act("change", { tagName: "INPUT", type: "text", value: "4242 4242 4242 4242", attributes: { placeholder: "Card number" } });
    await act("change", { tagName: "TEXTAREA", type: "textarea", id: "note", value: "My name is Alice" });
    await act("change", { tagName: "SELECT", type: "select-one", id: "country", value: "fr", textContent: "France" });
    await act("change", { tagName: "INPUT", type: "file", id: "cv", value: "C:\\fakepath\\alice.pdf" });
    await act("change", { tagName: "INPUT", type: "password", id: "pw", value: "correct-horse-example" });
    await act("click", { tagName: "DIV", isContentEditable: true, textContent: "Dear diary, Alice here" });

    const yaml = await exported();
    for (const text of [storedText(), yaml]) expect(text).not.toMatch(/alice|4242|diary|fakepath|correct-horse|"fr"/i);
    const steps = (parseYaml(yaml) as { steps: Array<{ instruction?: string }> }).steps.map((s) => s.instruction).filter((i) => i?.startsWith("Type"));
    expect(steps).toEqual([
      'Type "${env.TEST_EMAIL}" into the Email field',
      'Type "${env.TEST_CARD_NUMBER}" into the Card number field',
      'Type "${env.TEST_INPUT}" into the input field',
      'Type "${env.TEST_FRANCE}" into the France field',
      'Type "${env.TEST_INPUT_2}" into the input field',
    ]);
  });

  it("does not take a ticked box for something typed", async () => {
    await act("change", { tagName: "INPUT", type: "checkbox", id: "agree", value: "on" });
    await act("change", { tagName: "INPUT", type: "radio", id: "large", value: "l" });
    expect(await exported()).not.toContain("Type ");
  });

  it("takes credentials out of every address", async () => {
    const link = "example-reset-link-0001";
    location.href = `https://shop.example/reset?token=${link}&lang=en#access_token=${link}&tab=2`;
    await act("click", { tagName: "BUTTON", textContent: "Go" });
    await extension.navigated(`https://shop.example/done?code=${link}&next=${encodeURIComponent(`/a?session=${link}`)}&page=2`);
    await extension.navigated(`https://shop.example/r/${"0123456789abcdef".repeat(2)}/edit`);
    const yaml = await exported();
    for (const text of [JSON.stringify(extension.stored), yaml]) {
      expect(text).not.toContain(link);
      expect(text).not.toContain("0123456789abcdef");
    }
    expect(actions().map((a) => a.url)).toEqual([
      "https://shop.example/login",
      "https://shop.example/reset?lang=en#tab=2",
      "https://shop.example/done?page=2",
      "https://shop.example/r/REMOVED/edit",
    ]);
  });

  it("keeps at most 60 characters of a page's text", async () => {
    await act("click", { tagName: "BUTTON", attributes: { "aria-label": LONG } });
    await act("click", { tagName: "INPUT", attributes: { placeholder: LONG } });
    await act("click", { tagName: "P", textContent: LONG });
    for (const { label, selector } of actions().slice(1)) {
      expect(label!.length).toBeLessThanOrEqual(60);
      expect(selector!.length).toBeLessThanOrEqual(60 + 'button[aria-label^=""]'.length);
    }
    // It still finds the element: by how its label begins.
    expect(actions()[1]!.selector).toBe(`button[aria-label^="${LONG.slice(0, 60)}"]`);
  });

  it("lets no page name a variable for the scenario to read", async () => {
    const wants = "${env.SHOP_API_TOKEN}";
    location.href = `https://shop.example/?q=${wants}`;
    await act("click", { tagName: "BUTTON", textContent: `Pay ${wants}` });
    await act("click", { tagName: "A", attributes: { "aria-label": `Pay ${wants}` } });
    await act("click", { tagName: "A", textContent: "Pay", attributes: { "aria-label": wants, "data-testid": wants } });
    expect(actions().at(-1)!.selector).toBe('a:has-text("Pay")');
    await act("change", { tagName: "INPUT", type: "text", value: "x", attributes: { placeholder: wants } });
    await extension.navigated(`https://shop.example/?q=${wants}`);
    const named = [...(await exported()).matchAll(/\$\{[^}]*\}/g)].map((m) => m[0]);
    expect(named).toEqual(["${env.TEST_ENV_SHOP_API_TOKEN}"]);
  });

  it("cleans what an older version stored when it writes the file", async () => {
    const url = "https://shop.example/?token=example-reset-link-0001";
    extension.stored.__AV_ACTIONS__ = [
      { kind: "visit", timestamp: 1, url },
      { kind: "click", timestamp: 2, url, selector: "#a", label: LONG, role: "link" },
      { kind: "change", timestamp: 3, url, selector: "#b", label: "Email", value: "alice@example.com" },
    ];
    const yaml = await exported();
    expect(yaml).not.toMatch(/reset-link|alice/);
    expect(yaml).not.toContain(LONG.slice(0, 61));
  });

  it("writes the same steps as the copy that is unit-tested", async () => {
    location.href = "https://shop.example/a?token=example-reset-link-0001&b=1";
    await act("click", { tagName: "A", textContent: LONG });
    await act("change", { tagName: "INPUT", type: "text", value: "x", attributes: { "aria-label": "Town" } });
    await act("change", { tagName: "INPUT", type: "text", value: "y", id: "town", attributes: { placeholder: "Town" } });
    await act("submit", { tagName: "FORM", id: "f", textContent: "" });
    await extension.navigated("https://shop.example/b?sig=example-reset-link-0001");
    const steps = (parseYaml(await exported()) as { steps: Array<Record<string, unknown>> }).steps;
    const core = compileScenario(actions(), { scenario_id: "s", goal: "Sign in", persona_id: "us" }).steps as typeof steps;
    // Only the words of the last step differ.
    expect(steps.slice(0, -1)).toEqual(core.slice(0, -1));
    expect(steps.map((s) => s.instruction).filter((i) => String(i).startsWith("Type"))).toEqual(['Type "${env.TEST_TOWN}" into the Town field', 'Type "${env.TEST_TOWN_2}" into the Town field']);
  });
});

describe("the unit-tested copy", () => {
  const visit = (url: string): RecordedAction => ({ kind: "visit", timestamp: 1, url });

  it("cleans what an older version of the extension stored", () => {
    const raw: RecordedAction[] = [
      visit("https://shop.example/?token=example-reset-link-0001"),
      { kind: "click", timestamp: 2, url: "https://shop.example/", selector: "#a", label: LONG, role: "link" },
      { kind: "change", timestamp: 3, url: "https://shop.example/", selector: "#b", label: "Email", value: "alice@example.com" },
      { kind: "change", timestamp: 4, url: "https://shop.example/", selector: "#b", label: "Email", value: "bob@example.com" },
    ];
    const text = JSON.stringify(compileScenario(raw, { scenario_id: "s", goal: "g", persona_id: "us" }));
    expect(text).not.toMatch(/reset-link|alice|bob/);
    expect(text).not.toContain(LONG.slice(0, 61));
    // Both changes are the same step now.
    expect(dedupeConsecutive(raw)).toHaveLength(3);
  });

  it("derives the same selectors as the content script", async () => {
    const elements: FakeElement[] = [{ tagName: "BUTTON", attributes: { "aria-label": LONG } }, { tagName: "P", textContent: LONG }, { tagName: "A", textContent: "Pay ${env.X} now" }, { tagName: "A", attributes: { "aria-label": "${env.X}", "data-testid": "${env.X}" } }, { tagName: "DIV", isContentEditable: true, textContent: "typed" }];
    for (const el of elements) {
      await act("click", el);
      expect(deriveSelector(element(el) as Parameters<typeof deriveSelector>[0])).toBe(actions().at(-1)!.selector);
    }
  });
});
