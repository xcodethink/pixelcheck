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

/**
 * Fields the code always sets, and an MCP reply may leave out
 * (src/mcp/reply-shape.ts), so the schemas do not require them: these, and
 * inside `screenshot`, `layout` and `dom` a picture's checksum and the headings.
 */
type LeftOutOfReplies = "url_input" | "persona_id" | "artifacts_dir" | "screenshot" | "layout" | "dom";

describe("hand-written result types match their zod schemas", () => {
  it("SeeResult and SeeResultSchema", () => {
    expectTypeOf<Misfits<SeeResult, SeeResultShape>>().toEqualTypeOf<never>();
    expectTypeOf<Misfits<SeeResultShape, SeeResult>>().toEqualTypeOf<"schema_version" | "loaded_at" | LeftOutOfReplies>();
    expectTypeOf<OnlyIn<SeeResult, SeeResultShape>>().toEqualTypeOf<never>();
    expectTypeOf<OnlyIn<SeeResultShape, SeeResult>>().toEqualTypeOf<never>();
  });

  it("ActResult and ActResultSchema", () => {
    expectTypeOf<Misfits<ActResult, ActResultShape>>().toEqualTypeOf<never>();
    // `steps` for what the next test names.
    expectTypeOf<Misfits<ActResultShape, ActResult>>().toEqualTypeOf<
      "schema_version" | "started_at" | "finished_at" | "steps" | LeftOutOfReplies
    >();
    expectTypeOf<OnlyIn<ActResult, ActResultShape>>().toEqualTypeOf<never>();
    // The schema keeps the optional cache annotation every primitive result
    // has; `act` is never cached, so its interface leaves it out.
    expectTypeOf<OnlyIn<ActResultShape, ActResult>>().toEqualTypeOf<"cache">();
  });

  it("ActStepResult and ActStepResultSchema", () => {
    expectTypeOf<Misfits<ActStepResult, ActStepResultShape>>().toEqualTypeOf<never>();
    expectTypeOf<Misfits<ActStepResultShape, ActStepResult>>().toEqualTypeOf<"cost_usd" | "screenshot">();
    expectTypeOf<OnlyIn<ActStepResult, ActStepResultShape>>().toEqualTypeOf<never>();
    expectTypeOf<OnlyIn<ActStepResultShape, ActStepResult>>().toEqualTypeOf<never>();
  });

  it("ExtractResult and ExtractResultSchema", () => {
    expectTypeOf<Misfits<ExtractResult, ExtractResultShape>>().toEqualTypeOf<never>();
    // The schema echoes the caller's JSON Schema back as any value; the
    // interface types it as the subset `extract` accepts.
    expectTypeOf<Misfits<ExtractResultShape, ExtractResult>>().toEqualTypeOf<
      "schema_version" | "schema_used" | "loaded_at" | LeftOutOfReplies
    >();
    expectTypeOf<OnlyIn<ExtractResult, ExtractResultShape>>().toEqualTypeOf<never>();
    expectTypeOf<OnlyIn<ExtractResultShape, ExtractResult>>().toEqualTypeOf<never>();
  });
});
