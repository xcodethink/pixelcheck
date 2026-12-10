/**
 * `see`, `act` and `extract` describe their results twice: a hand-written
 * interface next to the code, and a zod schema in `src/core/result-schema.ts`
 * that the MCP server validates replies against and that `docs/schemas/` is
 * generated from. Nothing tied the two together, so one could change without
 * the other.
 *
 * These are compile-time checks. The assertions do nothing when vitest runs
 * them; `npm run typecheck:tests` fails when one does not hold.
 *
 * For each pair:
 *   - every field both sides declare has a compatible type: what the code
 *     returns fits the schema;
 *   - the fields only one side has, and the fields whose schema type is wider
 *     than the interface's, are exactly the ones listed here, each with its
 *     reason. A new difference fails, and so does fixing a listed one without
 *     taking it off the list.
 */

import { describe, it, expectTypeOf } from "vitest";

import type { SeeResult } from "../src/core/primitives/see.js";
import type { ActResult, ActStepResult } from "../src/core/primitives/act.js";
import type { ExtractResult } from "../src/core/primitives/extract.js";
import type {
  SeeResultShape,
  ActResultShape,
  ActStepResultShape,
  ExtractResultShape,
} from "../src/core/result-schema.js";

/** Fields both types declare whose type in `A` does not fit the one in `B`. */
type Misfits<A, B> = {
  [K in keyof A & keyof B]-?: [A[K]] extends [B[K]] ? never : K;
}[keyof A & keyof B];

/** Fields only `A` declares. */
type OnlyIn<A, B> = Exclude<keyof A, keyof B>;

// Every result schema marks `schema_version` optional so that results written
// before the field existed still parse. The code always sets it.

describe("hand-written result types match their zod schemas", () => {
  it("SeeResult and SeeResultSchema", () => {
    expectTypeOf<Misfits<SeeResult, SeeResultShape>>().toEqualTypeOf<never>();
    expectTypeOf<Misfits<SeeResultShape, SeeResult>>().toEqualTypeOf<"schema_version">();
    // `see` returns these when a goal is set, but the schema does not declare
    // them, so neither does docs/schemas/see-result.schema.json.
    expectTypeOf<OnlyIn<SeeResult, SeeResultShape>>().toEqualTypeOf<"visual_state" | "key_elements">();
    expectTypeOf<OnlyIn<SeeResultShape, SeeResult>>().toEqualTypeOf<never>();
  });

  it("ActResult and ActResultSchema", () => {
    expectTypeOf<Misfits<ActResult, ActResultShape>>().toEqualTypeOf<never>();
    expectTypeOf<Misfits<ActResultShape, ActResult>>().toEqualTypeOf<"schema_version">();
    expectTypeOf<OnlyIn<ActResult, ActResultShape>>().toEqualTypeOf<never>();
    // The schema keeps the optional cache annotation every primitive result
    // has; `act` is never cached, so its interface leaves it out.
    expectTypeOf<OnlyIn<ActResultShape, ActResult>>().toEqualTypeOf<"cache">();
  });

  it("ActStepResult and ActStepResultSchema", () => {
    expectTypeOf<Misfits<ActStepResult, ActStepResultShape>>().toEqualTypeOf<never>();
    expectTypeOf<Misfits<ActStepResultShape, ActStepResult>>().toEqualTypeOf<never>();
    expectTypeOf<OnlyIn<ActStepResult, ActStepResultShape>>().toEqualTypeOf<never>();
    expectTypeOf<OnlyIn<ActStepResultShape, ActStepResult>>().toEqualTypeOf<never>();
  });

  it("ExtractResult and ExtractResultSchema", () => {
    expectTypeOf<Misfits<ExtractResult, ExtractResultShape>>().toEqualTypeOf<never>();
    // The schema echoes the caller's JSON Schema back as any value; the
    // interface types it as the subset `extract` accepts.
    expectTypeOf<Misfits<ExtractResultShape, ExtractResult>>().toEqualTypeOf<
      "schema_version" | "schema_used"
    >();
    expectTypeOf<OnlyIn<ExtractResult, ExtractResultShape>>().toEqualTypeOf<never>();
    expectTypeOf<OnlyIn<ExtractResultShape, ExtractResult>>().toEqualTypeOf<never>();
  });
});
