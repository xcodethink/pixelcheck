/**
 * Which names and labels hide a field's value.
 *
 * One list decides it for the three places that read field values: the
 * page summary, the masking of screenshots, and the look `act` takes at a
 * field it filled, for its reply and for a saved test. A field named
 * `author`, `passenger`, `discard` or `compass` used to match it, because
 * those words contain "auth", "pass" and "card", so the value of an ordinary
 * field came back as `[redacted]`. A field that only its label told to be
 * secret did not match, and its value was shown.
 *
 * All three read the page inside the browser, so only a real browser can
 * show whether they agree.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type Page } from "playwright";

import { extractDomSummary, readPageText } from "../../src/agent/dom-summary.js";
import { redactSensitiveInputs } from "../../src/core/recorder.js";
import type { FieldFacts } from "../../src/core/codegen/redact-values.js";
import { act } from "../../src/core/primitives/act.js";

const ORDINARY = [
  "author",
  "authors",
  "article_author",
  "articleAuthor",
  "author-name",
  "Author",
  "passenger",
  "passengers",
  "passenger_name",
  "passengerName",
  "discard",
  "compass",
];

const SENSITIVE = [
  "authorization",
  "auth_token",
  "authToken",
  "auth",
  "author_token",
  "authorToken",
  "authorized",
  "passport",
  "passport_author",
  "password",
  "passengerPassport",
  "discard_card",
  "card_number",
  "compass_secret",
  "encompass",
  "userPin",
  "PassWord",
];

const html = `<!doctype html><body>${[...ORDINARY, ...SENSITIVE]
  .map((name, i) => `<input id="f${i}" name="${name}" value="value-${i}" maxlength="8">`)
  .join("")}</body>`;

/** Fields that a word people read tells to be secret, each with `ID` for its id and `VALUE` for what is in it. */
const SECRET_LABELS: Record<string, string> = {
  "a label around it": `<label>Card number <input id="ID" value="VALUE"></label>`,
  "a label for it": `<label for="ID">Recovery code</label><input id="ID" value="VALUE">`,
  "a label with a line break": `<label>Security\n     code <input id="ID" value="VALUE"></label>`,
  "a label whose words are in elements": `<label><b>Account</b> <i>number</i> <input id="ID" value="VALUE"></label>`,
  "the second of two labels": `<label for="ID">Number</label><label for="ID">IBAN</label><input id="ID" value="VALUE">`,
  "aria-labelledby": `<b id="ID-b">One-time</b><b id="ID-c">code</b><input id="ID" aria-labelledby="ID-b ID-c" value="VALUE">`,
  "aria-label": `<input id="ID" aria-label="Security code" value="VALUE">`,
  "a placeholder": `<input id="ID" placeholder="Verification code" value="VALUE">`,
  "a code to confirm with": `<label>Confirmation code <input id="ID" value="VALUE"></label>`,
  "a code by its length": `<label>6-digit code <input id="ID" value="VALUE"></label>`,
  "autocomplete with a section": `<input id="ID" autocomplete="billing cc-exp" value="VALUE">`,
  "autocomplete with the month a card ends": `<input id="ID" autocomplete="cc-exp-month" value="VALUE">`,
  "a label of a text area": `<label>Private key <textarea id="ID">VALUE</textarea></label>`,
};
const ORDINARY_LABELS: Record<string, string> = {
  "One-time donation": `<label>One-time donation <input id="ID" value="VALUE"></label>`,
  "the name of who holds a card": `<input id="ID" name="ccname" autocomplete="cc-name" value="VALUE">`,
  "Passenger name": `<label>Passenger name <input id="ID" value="VALUE"></label>`,
  "Discard after (days)": `<label for="ID">Discard after (days)</label><input id="ID" value="VALUE">`,
  "Author": `<b id="ID-b">Author</b><input id="ID" aria-labelledby="ID-b" value="VALUE">`,
  "Map assets, where only the joined words match": `<label>Map assets <input id="ID" value="VALUE"></label>`,
  "a text about a password in the field itself": `<label>Note <textarea id="ID">VALUE my password is safe</textarea></label>`,
  "a label with styles in it": `<label>Town <style>.card { color: red }</style><input id="ID" value="VALUE"></label>`,
  "a field next to one with a label": `<label for="other-ID">Card number</label><input id="other-ID"><input id="ID" value="VALUE">`,
};
/** Fields the summary shows a value of and nobody types in; a mask leaves them alone. */
const ORDINARY_CHOICES: Record<string, string> = {
  "a list with a town in it": `<label>Country <select id="ID"><option value="x">Wales</option><option value="VALUE" selected>Cardiff</option></select></label>`,
  "a checkbox": `<label><input type="checkbox" id="ID" value="VALUE" checked> Save this card</label>`,
};
const SECRET_CHOICES: Record<string, string> = {
  "a list by its label": `<label>Account number <select id="ID"><option value="VALUE" selected>Shown VALUE</option></select></label>`,
};

/** The same fields in the page itself, in a frame, in an open shadow root and in a closed one. */
const PLACES = ["page", "frame", "open", "closed"] as const;
type Place = (typeof PLACES)[number];

const LABELLED = [
  ...[SECRET_LABELS, SECRET_CHOICES].flatMap((rows) => Object.entries(rows).map(([what, code]) => ({ what, code, secret: true }))),
  ...[ORDINARY_LABELS, ORDINARY_CHOICES].flatMap((rows) => Object.entries(rows).map(([what, code]) => ({ what, code, secret: false }))),
].map((row, i) => ({ ...row, id: `n${i}`, typed: !/<select|checkbox/.test(row.code) }));

const valueOf = (place: Place, id: string): string => `${place}-${id}-is`;
const fieldsIn = (place: Place): string =>
  LABELLED.map(({ code, id }) => `<p>${code.replaceAll("ID", id).replaceAll("VALUE", valueOf(place, id))}</p>`).join("");
const LABEL_PAGES: Record<string, string> = {
  "/labels": `<!doctype html><title>Labels</title><h1>Labels</h1>${fieldsIn("page")}<iframe src="/frame" width="600" height="1200"></iframe><div id="open"></div><div id="closed"></div><script>
    for (const mode of ["open", "closed"]) {
      const root = document.getElementById(mode).attachShadow({ mode });
      root.innerHTML = ${JSON.stringify({ open: fieldsIn("open"), closed: fieldsIn("closed") }).replaceAll("</", "<\\/")}[mode];
      window[mode + "Root"] = root;
    }</script>`,
  "/frame": `<!doctype html>${fieldsIn("frame")}`,
};

let browser: Browser;
let server: http.Server;
let base: string;
let workspace: string;

beforeAll(async () => {
  browser = await chromium.launch();
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "field-names-"));
  server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(LABEL_PAGES[req.url ?? ""] ?? html);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("names that hide a field's value", () => {
  it("are the same in the page summary and in a masked screenshot", async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(html);
      const summary = (await extractDomSummary(page, 100, 5000)).elements;
      const pass = await redactSensitiveInputs(page);
      const masked: Record<string, boolean> = await page.evaluate(() =>
        Object.fromEntries(
          Array.from(document.querySelectorAll("input")).map((el) => [el.name, el.value === "********"]),
        ),
      );
      await pass.restore();

      const inSummary = Object.fromEntries(
        [...ORDINARY, ...SENSITIVE].map((name, i) => [name, !summary.includes(`value="value-${i}"`)]),
      );
      const wanted = Object.fromEntries([
        ...ORDINARY.map((n) => [n, false]),
        ...SENSITIVE.map((n) => [n, true]),
      ]);
      expect(inSummary).toEqual(wanted);
      expect(masked).toEqual(wanted);
    } finally {
      await page.close();
    }
  });

  it("are the same in the value a fill reads back", async () => {
    const names = [...ORDINARY, ...SENSITIVE];
    // Every field keeps 8 characters, so each fill is reported.
    const r = await act({
      url: base,
      steps: names.map((_n, i) => ({ type: "fill" as const, selector: `#f${i}`, value: `typed-${i}-long` })),
      artifactsRoot: workspace,
      waitFor: "domcontentloaded",
    });
    const hidden = Object.fromEntries(
      names.map((name, i) => [name, (r.steps[i]!.output as { value?: string }).value === "[redacted]"]),
    );
    expect(hidden).toEqual(
      Object.fromEntries([...ORDINARY.map((n) => [n, false]), ...SENSITIVE.map((n) => [n, true])]),
    );
  }, 60_000);
});

describe("words people read that hide a field's value", () => {
  afterEach(() => vi.restoreAllMocks());

  /** For each field, whether it is hidden, by the place it is in and what tells it. */
  const byWhat = (rows: typeof LABELLED, places: readonly Place[], hidden: (place: Place, id: string) => boolean): Record<string, boolean> =>
    Object.fromEntries(places.flatMap((place) => rows.map(({ what, id }) => [`${place}: ${what}`, hidden(place, id)])));
  const wanted = (rows: typeof LABELLED, places: readonly Place[]): Record<string, boolean> =>
    byWhat(rows, places, (_place, id) => rows.find((r) => r.id === id)!.secret);

  const labelsPage = async (): Promise<Page> => {
    const page = await browser.newPage();
    await page.goto(`${base}labels`);
    return page;
  };
  /** What every field holds, in every place, by its value at the start. */
  const heldNow = async (page: Page): Promise<Record<Place, Record<string, string>>> => {
    const read = (root: ParentNode): Record<string, string> =>
      Object.fromEntries(Array.from(root.querySelectorAll("input, textarea, select")).map((f) => [f.id, (f as HTMLInputElement).value]));
    const inPage = (which: string) => page.evaluate(`(${read.toString()})(${which})`) as Promise<Record<string, string>>;
    return {
      page: await inPage("document"),
      open: await inPage("openRoot"),
      closed: await inPage("closedRoot"),
      frame: (await page.frames()[1]!.evaluate(`(${read.toString()})(document)`)) as Record<string, string>,
    };
  };

  it("hide it in the page summary", async () => {
    const page = await labelsPage();
    try {
      const { elements } = await extractDomSummary(page, 200, 20_000);
      // What is in a closed shadow root is not in the summary at all.
      const places = ["page", "frame", "open"] as const;
      expect(byWhat(LABELLED, places, (place, id) => !elements.includes(valueOf(place, id)))).toEqual(wanted(LABELLED, places));
      expect(elements).toContain("Cardiff");
    } finally {
      await page.close();
    }
  });

  it("hide it in a part of the page whose label is outside that part", async () => {
    const page = await browser.newPage();
    try {
      await page.setContent('<label for="n">Card number</label><div id="part"><input id="n" value="card-is"><input value="other-is"></div>');
      const text = await readPageText(page, "#part");
      expect(text).toContain("other-is");
      expect(text).not.toContain("card-is");
    } finally {
      await page.close();
    }
  });

  it("mask it in a screenshot, and only there", async () => {
    const page = await labelsPage();
    try {
      const before = await heldNow(page);
      const pass = await redactSensitiveInputs(page);
      const during = await heldNow(page);
      await pass.restore();
      const typed = LABELLED.filter((r) => r.typed);
      expect(byWhat(typed, PLACES, (place, id) => during[place][id] === "********")).toEqual(wanted(typed, PLACES));
      expect(await heldNow(page)).toEqual(before);
    } finally {
      await page.close();
    }
  });

  it("keep it out of a saved test, and out of the reply about a fill", async () => {
    const project = fs.mkdtempSync(path.join(fs.realpathSync(workspace), "project-"));
    fs.writeFileSync(path.join(project, "package.json"), "{}");
    vi.spyOn(process, "cwd").mockReturnValue(project);
    const typed = LABELLED.filter((r) => r.typed);
    const places = { page: "", open: "", frame: "iframe >> internal:control=enter-frame >> " };
    const steps = Object.entries(places).flatMap(([place, into]) => typed.map(({ id }) => ({ place: place as Place, id, selector: `${into}#${id}`, value: `typed ${place} ${id} so` })));
    const facts: Array<FieldFacts | undefined> = [];
    const r = await act({
      url: `${base}labels`,
      steps: steps.map(({ selector, value }) => ({ type: "fill" as const, selector, value })),
      artifactsRoot: workspace,
      saveTest: { file: "tests/labels.spec.ts" },
      _typed: (_value, field) => facts.push(field),
    });
    expect(r.saved_test).toMatchObject({ saved: true });
    const code = fs.readFileSync(path.join(project, "tests/labels.spec.ts"), "utf-8");
    const at = (place: Place, id: string): number => steps.findIndex((s) => s.place === place && s.id === id);
    const inPlaces = Object.keys(places) as Place[];
    expect(byWhat(typed, inPlaces, (place, id) => !code.includes(steps[at(place, id)]!.value))).toEqual(wanted(typed, inPlaces));
    expect(byWhat(typed, inPlaces, (place, id) => facts[at(place, id)]!.sensitive)).toEqual(wanted(typed, inPlaces));
  }, 60_000);
});
