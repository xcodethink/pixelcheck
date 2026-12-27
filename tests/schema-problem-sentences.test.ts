/**
 * The sentence for each way a value can break a schema. An AI reads it and
 * corrects its call, so it must name the place, what was expected and what
 * was sent.
 */
import { describe, expect, it } from "vitest";

import { compileSchema, problemsWith, type Schema } from "../src/core/schema-problems.js";

const says = (schema: Schema, value: unknown): string[] => problemsWith(compileSchema(schema), value).map((p) => p.text);
const field = (schema: Schema): Schema => ({ type: "object", properties: { a: schema } });

describe("a value of the wrong kind", () => {
  it.each([
    [{ type: "integer" }, 1.5, "`a` must be a whole number, not the number 1.5."],
    [{ type: ["string", "null"] }, 3, "`a` must be a string or null, not the number 3."],
    [{ type: "string" }, [1, 2], "`a` must be a string, not a list."],
    [{ type: "array" }, { b: 1 }, "`a` must be a list, not an object."],
    [{ type: "object" }, null, "`a` must be an object, not null."],
    [{ type: "boolean" }, "false", '`a` must be a boolean (true or false), not the string "false".'],
    [{ type: "number" }, "x".repeat(50), `\`a\` must be a number, not the string "${"x".repeat(40)}…".`],
  ])("%j given %j", (schema, value, sentence) => {
    expect(says(field(schema as Schema), { a: value })).toEqual([sentence]);
  });
});

describe("a value out of bounds", () => {
  it.each([
    [{ type: "string", minLength: 1 }, "", "`a` must not be empty."],
    [{ type: "string", minLength: 3 }, "ab", "`a` must NOT have fewer than 3 characters."],
    [{ type: "number", maximum: 10 }, 11, "`a` must be at most 10, not 11."],
    [{ enum: ["x", 2] }, "y", '`a` must be one of "x", 2, not the string "y".'],
    [{ type: "array", maxItems: 1 }, [1, 2], "`a` must NOT have more than 1 items."],
  ])("%j given %j", (schema, value, sentence) => {
    expect(says(field(schema as Schema), { a: value })).toEqual([sentence]);
  });

  it("names the arguments as a whole when the rule is about all of them", () => {
    expect(says({ type: "object", minProperties: 1 }, {})).toEqual(["`arguments` must NOT have fewer than 1 properties."]);
  });
});

it("names the place inside lists and under names with a slash", () => {
  const schema: Schema = {
    type: "object",
    properties: { "a/b": { type: "array", items: { type: "object", required: ["c"], properties: { "d~e": { type: "string" } } } } },
  };
  expect(says(schema, { "a/b": [{ c: 1 }, { "d~e": 1 }] })).toEqual([
    "`a/b[1].c` is required but was not given.",
    "`a/b[1].d~e` must be a string, not the number 1.",
  ]);
});
