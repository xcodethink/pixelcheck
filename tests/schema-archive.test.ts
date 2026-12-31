/**
 * Results outlive the release that wrote them. For each major version of the
 * result contract, docs/schemas/archive/ keeps the last schemas published, and
 * these tests hold that a result a released version wrote still validates.
 */

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv, { type AnySchemaObject } from "ajv";
import addFormats from "ajv-formats";
import { RESULT_SCHEMA_VERSION } from "../src/core/result-schema.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ARCHIVE = path.resolve(here, "../docs/schemas/archive");
const versions = fs
  .readdirSync(ARCHIVE, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();

function schemaFiles(version: string): string[] {
  return fs.readdirSync(path.join(ARCHIVE, version)).filter((f) => f.endsWith(".schema.json"));
}

function compile(version: string, file: string) {
  const ajv = new Ajv({ strict: false, allErrors: true });
  addFormats(ajv);
  return ajv.compile(JSON.parse(fs.readFileSync(path.join(ARCHIVE, version, file), "utf8")) as AnySchemaObject);
}

describe("archived result schemas", () => {
  it("has one folder for every earlier major version", () => {
    const current = Number(RESULT_SCHEMA_VERSION.split(".")[0]);
    const majors = new Set(versions.map((v) => Number(v.split(".")[0])));
    for (let major = 1; major < current; major++) {
      expect(majors.has(major), `no archived schemas for ${major}.x: copy docs/schemas/ as the last ${major}.x release had it`).toBe(true);
    }
  });

  it.each(versions)("%s: is complete, and says its version", (version) => {
    const index = JSON.parse(fs.readFileSync(path.join(ARCHIVE, version, "index.json"), "utf8")) as {
      "x-result-schema-version": string;
      schemas: Array<{ file: string }>;
    };
    expect(index["x-result-schema-version"]).toBe(version);
    expect(schemaFiles(version).sort()).toEqual(index.schemas.map((s) => s.file).sort());
  });

  // One test for each file: all of a version in one took 3 of its 5 seconds on a slow machine.
  it.each(versions.flatMap((version) => schemaFiles(version).map((file) => [version, file])))("%s: %s compiles", (version, file) => {
    expect(() => compile(version, file)).not.toThrow();
  });

  it.each(["see", "act"])("a `%s` result written by 4.0.1 validates against 2.1.0", (tool) => {
    const result = JSON.parse(fs.readFileSync(path.join(here, "fixtures/results-2.1.0", `${tool}.json`), "utf8")) as Record<string, unknown>;
    const validate = compile("2.1.0", `${tool}-result.schema.json`);
    expect(validate(result), JSON.stringify(validate.errors)).toBe(true);
    // The schema does check: a result without its status is refused.
    expect(validate({ ...result, status: undefined })).toBe(false);
  });
});
