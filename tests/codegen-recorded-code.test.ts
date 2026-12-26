/**
 * A recording as a test of the project: nothing that was typed is in it,
 * and it still does what was done.
 */
import { describe, expect, it } from "vitest";

import { recordedTest, type RecordedTest } from "../src/core/codegen/recorded-code.js";
import { runGenerated, syntaxErrors } from "./helpers/run-generated-test.js";

/** A text as the recorder writes it. */
const q = (text: string): string => `'${JSON.stringify(text).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")}'`;

const recording = (...lines: string[]): string =>
  ["import { test, expect } from '@playwright/test';", "", "test('test', async ({ page }) => {", ...lines.map((l) => `  ${l}`), "});"].join("\n");

const PASSWORD = "correct-horse-example";
const EMAIL = "alice@example.com";
const field = (name: string): string => `page.getByRole('textbox', { name: ${q(name)} })`;

const convert = (lines: string[], options: { keepValues?: boolean; projectSecrets?: string[]; name?: string } = {}): RecordedTest =>
  recordedTest(recording(...lines), { name: "login", projectSecrets: [], ...options });

const SIGN_IN = [
  "await page.goto('http://127.0.0.1:3000/login');",
  `await ${field("Email")}.click();`,
  `await ${field("Email")}.fill(${q(EMAIL)});`,
  `await ${field("Password")}.fill(${q(PASSWORD)});`,
  "await page.getByRole('button', { name: 'Sign in' }).click();",
  "await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();",
];

describe("a recording", () => {
  it("becomes a test in which everything typed comes from the environment", async () => {
    const { code, env, actions, notes } = convert(SIGN_IN);
    expect(code).toBe(`import { test, expect } from "@playwright/test";

// Set before running: TEST_EMAIL, TEST_PASSWORD
test("login", async ({ page }) => {
  await page.goto("http://127.0.0.1:3000/login");
  await page.getByRole("textbox", { name: "Email" }).click();
  await page.getByRole("textbox", { name: "Email" }).fill(process.env.TEST_EMAIL ?? "");
  await page.getByRole("textbox", { name: "Password" }).fill(process.env.TEST_PASSWORD ?? "");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
});
`);
    expect(env).toEqual([
      { name: "TEST_EMAIL", value: 'what you typed into "Email"' },
      { name: "TEST_PASSWORD", value: 'what you typed into "Password"' },
    ]);
    expect(actions).toBe(4);
    expect(notes).toEqual([]);

    const { calls } = await runGenerated(code, { TEST_EMAIL: EMAIL, TEST_PASSWORD: PASSWORD });
    expect(calls).toContain(`page.getByRole("textbox", {name: "Password"}).fill("${PASSWORD}")`);
  });

  it("keeps ordinary values with keepValues, and still no secret", () => {
    const { code, env } = convert(
      [
        ...SIGN_IN,
        `await page.locator('#field2').fill(${q("unnamed-field-value")});`,
        `await ${field("Where to?")}.fill('Berlin');`,
        `await ${field("City")}.fill('Hamburg');`,
        "await page.getByLabel('Country').selectOption('DE');",
        `await page.getByRole('searchbox').fill('shoes');`,
        `await ${field("Card number")}.fill('4242 4242 4242 4242');`,
        `await ${field("Message")}.fill('My card is 4242424242424242');`,
        `await ${field("Phone")}.fill('4242424242424242');`,
      ],
      { keepValues: true },
    );
    expect(code).toContain(`{ name: "Email" }).fill("${EMAIL}")`);
    expect(code).toContain('{ name: "City" }).fill("Hamburg")');
    expect(code).toContain('getByLabel("Country").selectOption("DE")');
    expect(code).toContain('getByRole("searchbox").fill("shoes")');
    expect(env.map((v) => v.name)).toEqual(["TEST_PASSWORD", "TEST_FIELD2", "TEST_WHERE_TO", "TEST_CARD_NUMBER", "TEST_MESSAGE", "TEST_PHONE"]);
    expect(code).not.toContain(PASSWORD);
    expect(code).not.toContain("unnamed-field-value");
    expect(code).not.toMatch(/4242/);
  });

  it.each([
    ["a name", `page.getByLabel('Password reset').getByLabel('Email')`],
    ["a selector", `page.locator('input[type="password"]')`],
    ["a group around it", `page.locator('div').filter({ hasText: /^Password$/ }).getByLabel('Name')`],
    ["no name at all", `page.getByRole('textbox')`],
    ["a question", `page.getByLabel('Name of your first pet (security question)')`],
  ])("keeps no value of a field that %s does not show to be an ordinary one", (_why, locator) => {
    const { code } = convert([`await ${locator}.fill('orange-example');`], { keepValues: true });
    expect(code).not.toContain("orange-example");
    expect(code).toContain("process.env.TEST_");
  });

  it.each([`it's "quoted"`, "back`tick ${process.env.HOME}", "line one\nline two", "back\\slash \\' \\\" end\\", "tab\tnull\0", "\u65e5\u672c\u8a9e 🙂", "a\u2028b\u202Ec"])(
    "carries over the exact value %j",
    async (value) => {
      const { code } = convert([`await ${field("Message")}.fill(${q(value)});`, `await page.getByText(${q(value)}).click();`], { keepValues: true });
      expect(syntaxErrors(code)).toEqual([]);
      const { calls } = await runGenerated(code);
      expect(calls).toContain(`page.getByRole("textbox", {name: "Message"}).fill(${JSON.stringify(value)})`);
      expect(calls).toContain(`page.getByText(${JSON.stringify(value)}).click()`);
    },
  );

  it("takes a value out wherever else it stands", async () => {
    const { code } = convert([
      "await page.goto('http://127.0.0.1:3000/hello?to=alice%40example.com&tab=1');",
      `await ${field("Email")}.fill(${q(EMAIL)});`,
      `await page.getByText('Signed in as alice@example.com').click();`,
      `await expect(page.getByTestId('who')).toContainText('alice@example.com (you)');`,
      `await expect(${field("Email")}).toHaveValue(${q(EMAIL)});`,
      `await page.locator('a[href="mailto:alice@example.com"]').click();`,
    ]);
    expect(code).not.toContain("alice");
    const { calls } = await runGenerated(code, { TEST_EMAIL: "bob@example.com" });
    expect(calls).toContain('page.goto("http://127.0.0.1:3000/hello?to=bob%40example.com&tab=1")');
    expect(calls).toContain('page.getByText("Signed in as bob@example.com").click()');
    expect(calls).toContain('expect(page.getByTestId("who")).toContainText("bob@example.com (you)")');
    expect(calls).toContain('expect(page.getByRole("textbox", {name: "Email"})).toHaveValue("bob@example.com")');
    expect(calls).toContain('page.locator("a[href=\\"mailto:bob@example.com\\"]").click()');
  });

  it("leaves the page's own words alone when what was typed is one of them", () => {
    const { code } = convert([
      `await ${field("City")}.fill('Berlin');`,
      "await page.getByRole('option', { name: 'Berlin' }).click();",
      `await ${field("Password")}.fill('password');`,
      "await page.locator('#password').press('Enter');",
    ]);
    expect(code).toContain('getByRole("option", { name: "Berlin" })');
    expect(code).toContain('locator("#password").press("Enter")');
    expect(code).toContain('{ name: "City" }).fill(process.env.TEST_CITY ?? "")');
  });

  it("is not stopped by typed words that the code has anyway", () => {
    const { code } = convert([
      ...["Enter", "button", "right", "page", "name"].map((word) => `await ${field("Password")}.fill('${word}');`),
      "await page.getByRole('button', { name: 'Next page' }).click({ button: 'right' });",
      `await ${field("Password")}.press('Enter');`,
    ]);
    expect(code).toContain('page.getByRole("button", { name: "Next page" }).click({ button: "right" });');
    expect(code).toContain('press("Enter")');
  });

  it("takes tokens out of addresses and off the page, without naming a variable after them", () => {
    const { code, env } = convert([
      "await page.goto('http://127.0.0.1:3000/reset?token=example-reset-link-0001&lang=en');",
      "await page.getByText('example-from-env-0001').click();",
    ], { projectSecrets: ["example-from-env-0001"] });
    expect(code).toContain('"http://127.0.0.1:3000/reset?token=" + encodeURIComponent(process.env.TEST_TOKEN ?? "") + "&lang=en"');
    expect(JSON.stringify([code, env])).not.toMatch(/reset-link|from.env/i);
  });

  it("does not name a variable after what is typed, when the field is", () => {
    const { code, env } = convert([`await ${field(PASSWORD)}.fill(${q(PASSWORD)});`]);
    expect(env).toEqual([{ name: "TEST_VALUE", value: "what you typed into a field" }]);
    expect(code).not.toMatch(/correct/i);
  });

  it("does not name one after another secret either", () => {
    const { code, env } = convert([`await ${field(`Answer to ${PASSWORD}`)}.fill('Rex');`, `await ${field("Password")}.fill(${q(PASSWORD)});`]);
    expect(env.map((v) => v.name)).toEqual(["TEST_PASSWORD", "TEST_VALUE"]);
    expect(code).not.toMatch(/correct/i);
  });

  it("reads the files to upload from the environment, since the recorder knows only their names", () => {
    const steps = ["await page.getByLabel('CV').setInputFiles('cv-of-alice.pdf');", "await page.getByLabel('More').setInputFiles(['a.png', 'b.png']);"];
    const { code, env } = convert(steps);
    expect(code).toContain('setInputFiles(process.env.TEST_CV ?? "")');
    expect(code).toContain('setInputFiles([process.env.TEST_MORE ?? "", process.env.TEST_MORE_2 ?? ""])');
    expect(env[0]).toEqual({ name: "TEST_CV", value: 'the path of the file to upload to "CV"' });
    expect(convert(steps, { keepValues: true }).code).toContain('setInputFiles("cv-of-alice.pdf")');
  });

  it("keeps an emptied field and an emptied list of files as they are", () => {
    const { code, env } = convert([`await ${field("Email")}.fill('');`, "await page.getByLabel('CV').setInputFiles([]);"]);
    expect(code).toContain('.fill("")');
    expect(code).toContain(".setInputFiles([])");
    expect(env).toEqual([]);
  });

  it("dismisses a dialog, and says so", async () => {
    const { code, notes } = convert([
      "page.once('dialog', dialog => {",
      "  console.log(`Dialog message: ${dialog.message()}`);",
      "  dialog.dismiss().catch(() => {});",
      "});",
      "await page.getByRole('button', { name: 'Delete' }).click();",
    ]);
    expect(code).toContain('page.once("dialog", (dialog) => dialog.dismiss());');
    expect(code).not.toContain("console.log");
    expect(notes.join()).toMatch(/dialog/i);
    expect(syntaxErrors(code)).toEqual([]);
  });

  it("follows a new tab and a download", async () => {
    const { code } = convert([
      "const page1Promise = page.waitForEvent('popup');",
      "await page.getByRole('link', { name: 'Terms' }).click();",
      "const page1 = await page1Promise;",
      "const downloadPromise = page1.waitForEvent('download');",
      "await page1.getByText('Save', { exact: true }).nth(1).click({",
      "  button: 'right',",
      "  position: {",
      "    x: 10,",
      "    y: 4.5",
      "  }",
      "});",
      "const download = await downloadPromise;",
    ]);
    const { calls } = await runGenerated(code);
    expect(calls).toEqual([
      'page.waitForEvent("popup")',
      'page.getByRole("link", {name: "Terms"}).click()',
      '<popup>.waitForEvent("download")',
      '<popup>.getByText("Save", {exact: true}).nth(1).click({button: "right", position: {x: 10, y: 4.5}})',
    ]);
  });

  it("leaves out a check of the page's structure that shows something typed, and says so", () => {
    const snapshot = (value: string): string[] => [
      `await ${field("PIN")}.fill('7');`,
      `await ${field("Password")}.fill(${q(PASSWORD)});`,
      "await expect(page.getByRole('main')).toMatchAriaSnapshot(`",
      '  - heading "Sign in" [level=1]',
      `  - textbox "Field": ${value}`,
      "  `);",
    ];
    for (const value of [PASSWORD, "7", '"7"']) {
      const { code, notes } = convert(snapshot(value));
      expect(code).not.toContain("toMatchAriaSnapshot");
      expect(code).toContain("// Left out: ");
      expect(notes.join()).toMatch(/left out/);
    }
    const { code } = convert(snapshot("17 years"));
    expect(code).toContain('- textbox "Field": 17 years');
    expect(syntaxErrors(code)).toEqual([]);
  });

  it("does not keep the characters typed with Alt held down", () => {
    const { code } = convert([
      `await ${field("Password")}.press('Alt+€');`,
      `await ${field("Password")}.press('ControlOrMeta+a');`,
      `await ${field("Password")}.press('Shift+Tab');`,
    ]);
    expect(code).not.toContain("€");
    expect(code).toContain('press("ControlOrMeta+a")');
    expect(code).toContain('press("Shift+Tab")');
  });

  it("suggests a check when none was recorded", () => {
    expect(convert(SIGN_IN.slice(0, -1)).notes.join()).toMatch(/No check was recorded/);
  });

  it.each([
    ["a call it does not know", `await ${field("Email")}.typeSlowly(${q(PASSWORD)});`],
    ["an argument it does not know", `await page.getByRole('button').click({ typed: ${q(PASSWORD)} });`],
  ])("takes the text of %s for something typed", (_what, line) => {
    expect(convert([line]).code).not.toContain(PASSWORD);
  });

  it.each([
    ["another form of text", `await ${field("Email")}.fill(\`${PASSWORD}\`);`],
    ["a comment", `// typed ${PASSWORD}`],
    ["half a file", "await page.goto('http://127.0.0.1"],
    ["a text of no call", `const typed = '${PASSWORD}';`],
  ])("refuses %s without repeating it", (_what, line) => {
    let message = "";
    try {
      convert([line]);
    } catch (err) {
      message = String(err);
    }
    expect(message).toMatch(/does not know/);
    expect(message).not.toContain(PASSWORD);
  });

  it("refuses a recording that does not begin or end as the recorder writes it", () => {
    const whole = recording("await page.getByRole('button').click();");
    for (const source of ["", whole.slice(0, -3), whole.replace("test('test'", `test('${PASSWORD}'`), `const a = '${PASSWORD}';\n${whole}`]) {
      expect(() => recordedTest(source, { name: "x", projectSecrets: [] })).toThrow(/does not know/);
    }
  });

  it("writes nothing when a secret stays in a place no variable can take", () => {
    expect(() =>
      convert([
        `await ${field("Password")}.fill('correct.horse.example');`,
        "await page.getByText(/correct\\.horse\\.example is weak/).click();",
      ]),
    ).toThrow(/secret/);
  });
});
