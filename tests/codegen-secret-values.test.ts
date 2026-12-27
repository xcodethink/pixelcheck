/**
 * The search for secrets in a test that is written to disk: which values are
 * secrets, how an address is taken apart, and that nothing is written when a
 * secret cannot be told apart.
 */
import { describe, expect, it } from "vitest";
import { NotWritableError, secretsInAddress, TestSecrets } from "../src/core/codegen/redact-values.js";
import { stringCode } from "../src/core/codegen/source-text.js";

const TOKEN = "blue-horse-battery-9";
const none = () => new TestSecrets([]);
/** What the code of an address gives when it runs with `env`. */
const runs = (code: string, env: Record<string, string>): unknown => new Function("process", `return ${code}`)({ env });

describe("a payment card number", () => {
  it("is a secret however it is written, and another number of that length is none", () => {
    for (const card of ["4111111111111111", "4111 1111 1111 1111", "5500-0055-5555-5559"]) expect(none().isIn(card), card).toBe(true);
    for (const other of ["4111111111111112", "2026122711480001", "411111111111"]) expect(none().isIn(other), other).toBe(false);
  });
});

describe("the secrets of an address", () => {
  it("are given decoded, a plus being a space in the query", () => {
    expect(secretsInAddress(`https://shop.example/reset?token=blue+horse%2F9battery`)).toEqual(["blue horse/9battery"]);
    expect(secretsInAddress(`https://shop.example/cart?size=large`)).toEqual([]);
    expect(secretsInAddress("not an address")).toEqual([]);
  });

  it("are put back exactly when the test runs, also a user name and password", () => {
    const secrets = none();
    const address = `https://alice:blue%20horse@shop.example/reset?token=${TOKEN}&next=cart`;
    const code = secrets.address(address, "the start address");
    expect(code).not.toMatch(/alice|blue|horse|battery/);
    const names = secrets.variables.map((v) => v.name);
    expect(names).toHaveLength(3);
    const values = Object.fromEntries(names.map((name) => [name, /USER/.test(name) ? "alice" : /PASSWORD/.test(name) ? "blue horse" : TOKEN]));
    expect(runs(code, values)).toBe(address);
  });

  it("that are not valid percent codes are put back as they were", () => {
    const secrets = none();
    const address = "https://shop.example/reset?token=100%25%zzbluehorse";
    const code = secrets.address(address, "the start address");
    expect(code).not.toContain("bluehorse");
    expect(code).not.toContain("encodeURIComponent");
    expect(runs(code, { [secrets.variables[0]!.name]: "100%25%zzbluehorse" })).toBe(address);
  });
});

describe("the name of a variable", () => {
  it("comes from the field, and is a name even when the field has none", () => {
    const secrets = none();
    secrets.variable("blue horse 1", "user[pinCode]", "a code");
    secrets.variable("blue horse 2", "***", "a code");
    secrets.variable("blue horse 3", "***", "a code");
    expect(secrets.variables.map((v) => v.name)).toEqual(["TEST_USER_PIN_CODE", "TEST_VALUE", "TEST_VALUE_2"]);
  });

  it("does not hold a secret that the page shows in the field's name", () => {
    const secrets = none();
    secrets.add(TOKEN, "token", "a token");
    secrets.variable("another horse 4", `field ${TOKEN}`, "a value");
    expect(secrets.variables.map((v) => v.name).join()).not.toMatch(/BLUE|HORSE/);
  });

  it("is one for a value that is used twice", () => {
    const secrets = none();
    expect(secrets.variable(TOKEN, "token", "a token")).toBe(secrets.text(TOKEN, "other", "a text"));
    expect(secrets.variables).toHaveLength(1);
  });
});

describe("a text", () => {
  it("is written as it is when it holds no secret, and read from a variable when it does", () => {
    const secrets = new TestSecrets([TOKEN]);
    expect(secrets.text("Large", "size", "a value")).toBe(stringCode("Large"));
    expect(secrets.text(`Bearer ${TOKEN}`, "header", "a value")).toMatch(/^process\.env\.TEST_\w+ \?\? ""$/);
  });

  it("that is empty, or nothing but a secret, is filled in as valid code", () => {
    const secrets = none();
    expect(secrets.filledIn("", stringCode)).toBe(stringCode(""));
    secrets.add(TOKEN, "token", "a token");
    expect(secrets.filledIn("", stringCode)).toBe(stringCode(""));
    expect(secrets.filledIn(TOKEN, stringCode)).toMatch(/^process\.env\.\w+ \?\? ""$/);
    expect(runs(secrets.filledIn(`a ${TOKEN} b`, stringCode), { [secrets.variables[0]!.name]: TOKEN })).toBe(`a ${TOKEN} b`);
    expect(runs(secrets.filledIn(`/x/${TOKEN}`, stringCode, { inUrl: true }), { [secrets.variables[0]!.name]: "a/b" })).toBe("/x/a%2Fb");
  });
});

describe("the last look at the code", () => {
  it("finds a secret in any form, and says where it is but not what", () => {
    const secrets = new TestSecrets(["project horse 77"]);
    secrets.add(TOKEN, "token", "a token");
    const check = (code: string, texts: { text: string; what: string }[] = []): string => {
      try {
        secrets.checkCode(code, texts);
        return "written";
      } catch (err) {
        expect(err).toBeInstanceOf(NotWritableError);
        return (err as Error).message;
      }
    };
    expect(check("await page.goto('/')")).toBe("written");
    expect(check(`x("${TOKEN}")`)).toContain("is also in the code");
    expect(check(`x("${encodeURIComponent("project horse 77")}")`)).toContain("is also in the code");
    expect(check(`x("${Buffer.from(TOKEN).toString("base64")}")`)).toContain("is also in the code");
    const told = check(`x("${TOKEN}")`, [{ text: `#row-${TOKEN}`, what: "the selector of step 2" }]);
    expect(told).toContain("is also in the selector of step 2");
    expect(told).not.toContain(TOKEN);
  });
});
