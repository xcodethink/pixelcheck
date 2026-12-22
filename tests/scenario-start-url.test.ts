/**
 * An autonomous scenario's start_url may use `${env.X}`, as a scripted
 * scenario's visit step may. The bundled smoke scenario starts at
 * `${env.BASE_URL}`, but nothing filled it, so the run tried to open the
 * literal text. The CLI now fills it for the scenarios it runs, and says
 * which variable is missing when one is not set.
 */
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  _resetInterpolatedEnvKeysForTests,
  buildExecutionMatrix,
  fillMatrixStartUrls,
  fillStartUrl,
  loadScenarioFile,
  readInterpolatedEnvKeys,
} from "../src/core/scenario.js";
import type { Scenario } from "../src/core/types.js";

const smoke = loadScenarioFile(path.resolve("scenarios/10-autonomous-smoke.yaml"));

afterEach(() => {
  _resetInterpolatedEnvKeysForTests();
});

describe("fillStartUrl", () => {
  it("fills the bundled smoke scenario's start_url from BASE_URL", () => {
    expect(smoke.start_url).toBe("${env.BASE_URL}");
    const filled = fillStartUrl(smoke, { BASE_URL: "https://shop.example/" });
    expect(filled.start_url).toBe("https://shop.example/");
    // Recorded like any other `${env.X}` a scenario reads, so its value is redacted.
    expect(readInterpolatedEnvKeys()).toContain("BASE_URL");
    // The loaded scenario is left as it was.
    expect(smoke.start_url).toBe("${env.BASE_URL}");
  });

  it("fills a variable inside a longer URL", () => {
    const s = { ...smoke, start_url: "${env.HOST}/pricing?ref=${env.REF}" };
    expect(fillStartUrl(s, { HOST: "https://shop.example", REF: "smoke" }).start_url).toBe(
      "https://shop.example/pricing?ref=smoke",
    );
  });

  it("names the variables that are not set", () => {
    expect(() => fillStartUrl(smoke, {})).toThrow(
      "Scenario 10-autonomous-smoke: start_url uses ${env.BASE_URL}, but that variable is not set. " +
        "Set BASE_URL, or write the URL in start_url.",
    );
    const two = { ...smoke, start_url: "${env.HOST}/${env.PATH_PART}" };
    expect(() => fillStartUrl(two, {})).toThrow(
      "start_url uses ${env.HOST}, ${env.PATH_PART}, but those variables are not set. Set HOST, PATH_PART,",
    );
  });

  it("leaves a start_url without variables, and a scripted scenario, as they are", () => {
    const plain = { ...smoke, start_url: "https://shop.example/" };
    expect(fillStartUrl(plain, {})).toBe(plain);
    const scripted = { ...smoke, mode: "scripted", start_url: "${env.BASE_URL}" } as Scenario;
    expect(fillStartUrl(scripted, {})).toBe(scripted);
  });
});

describe("fillMatrixStartUrls", () => {
  const forPersona = (id: string, personaId: string, startUrl: string): Scenario => ({
    ...smoke,
    id,
    start_url: startUrl,
    applies_to: { personas: [personaId] },
  });
  const shop = forPersona("shop", "us-desktop", "${env.SHOP_URL}");
  const admin = forPersona("admin", "jp-mobile", "${env.ADMIN_URL}");
  const env = { SHOP_URL: "https://shop.example/" };

  it("fills only the scenarios that will run", () => {
    const matrix = fillMatrixStartUrls(buildExecutionMatrix([shop, admin], new Set(["us-desktop"])), env);
    expect(matrix.map((u) => [u.scenario.id, u.personaId, u.scenario.start_url])).toEqual([
      ["shop", "us-desktop", "https://shop.example/"],
    ]);
  });

  it("names the missing variable of a scenario that will run", () => {
    expect(() =>
      fillMatrixStartUrls(buildExecutionMatrix([shop, admin], new Set(["us-desktop", "jp-mobile"])), env),
    ).toThrow("Scenario admin: start_url uses ${env.ADMIN_URL}, but that variable is not set.");
  });

  it("fills a scenario once for all its personas", () => {
    const both = { ...shop, applies_to: { personas: ["us-desktop", "jp-mobile"] } };
    const matrix = fillMatrixStartUrls(buildExecutionMatrix([both], new Set(["us-desktop", "jp-mobile"])), env);
    expect(matrix).toHaveLength(2);
    expect(matrix[0]!.scenario).toBe(matrix[1]!.scenario);
    expect(matrix[0]!.scenario.start_url).toBe("https://shop.example/");
  });
});
