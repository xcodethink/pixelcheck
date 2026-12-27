/**
 * PixelCheck's own secrets (the model key, the admin cookie, where run
 * notices are sent) cannot be read by a scenario or a persona: such a file
 * is often someone else's, and it chooses the address a value is sent to.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PRIVATE_ENV_KEYS } from "../src/core/private-env.js";
import { loadPersonaFile, resolveEnvPlaceholders, resolvePersonaSecrets } from "../src/core/persona.js";
import {
  _resetInterpolatedEnvKeysForTests,
  fillStartUrl,
  loadScenarioFile,
  readInterpolatedEnvKeys,
  substituteTemplate,
  substituteTemplateForModel,
} from "../src/core/scenario.js";
import { withRetry } from "../src/core/retry.js";
import { createStagehandWrapper } from "../src/core/stagehand-wrapper.js";
import type { Persona, Scenario } from "../src/core/types.js";

const VALUE = "https://private-value.example/7f2c91";
const NAMES = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ADMIN_COOKIE",
  "SLACK_WEBHOOK",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_CHAT_ID",
];

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "private-env-"));
  for (const name of NAMES) vi.stubEnv(name, VALUE);
  vi.stubEnv("TEAM_VALUE", "plain-value");
  _resetInterpolatedEnvKeysForTests();
});
afterEach(() => {
  vi.unstubAllEnvs();
  _resetInterpolatedEnvKeysForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The message `run` throws; fails when it does not throw. */
function refusal(run: () => unknown): string {
  try {
    run();
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("nothing was refused");
}

const env = () => process.env as Record<string, string>;

const persona = (over: Partial<Persona>): Persona =>
  ({
    id: "p",
    display_name: "P",
    country: "US",
    language: "en",
    locale: "en-US",
    timezone: "America/New_York",
    device_class: "desktop",
    payment_tier: "free",
    mental_model: "m",
    critical_concerns: [],
    ...over,
  }) as Persona;

describe("the variables a scenario or persona may not read", () => {
  it("are the keys, the admin cookie and the notification settings", () => {
    expect([...PRIVATE_ENV_KEYS].sort()).toEqual([...NAMES].sort());
  });

  it.each(NAMES)("%s is refused in a step, a model instruction, a start_url and a persona", (name) => {
    const start = { id: "s", mode: "autonomous", start_url: `https://x.example/?k=\${env.${name}}` } as Scenario;
    const messages = [
      refusal(() => substituteTemplate(`https://x.example/?k=\${env.${name}}`, { env: env() })),
      refusal(() => substituteTemplateForModel(`Type \${env.${name}}`, { env: env() })),
      refusal(() => fillStartUrl(start)),
      refusal(() => resolveEnvPlaceholders(`\${${name}}`)),
      refusal(() => resolvePersonaSecrets(persona({ test_credentials: { login: `\${${name}}` } }))),
    ];
    for (const message of messages) {
      expect(message).toContain(name);
      expect(message).toMatch(/another name/);
      expect(message).not.toContain(VALUE);
    }
    expect(readInterpolatedEnvKeys()).toEqual([]);
  });

  it("are refused in any letter case, as Windows reads them, and also when not set", () => {
    vi.stubEnv("anthropic_api_key", VALUE);
    expect(refusal(() => substituteTemplate("${env.anthropic_api_key}", { env: env() }))).not.toContain(VALUE);
    expect(refusal(() => substituteTemplate("${env.SLACK_WEBHOOK}", { env: {} }))).toContain("SLACK_WEBHOOK");
  });

  it("does not stand in the way of any other variable", () => {
    expect(substituteTemplate("v=${env.TEAM_VALUE}", { env: env() })).toBe("v=plain-value");
    expect(substituteTemplate("v=${env.NOT_SET_ANYWHERE}", { env: env() })).toBe("v=${env.NOT_SET_ANYWHERE}");
    expect(resolveEnvPlaceholders("${TEAM_VALUE}")).toBe("plain-value");
  });

  it("a refused variable is not tried again", async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          return substituteTemplate("${env.ADMIN_COOKIE}", { env: env() });
        },
        { maxRetries: 3, backoffMs: 1 },
      ),
    ).rejects.toThrow(/ADMIN_COOKIE/);
    expect(calls).toBe(1);
  });

  it("cannot be used as a persona's proxy", async () => {
    await expect(
      createStagehandWrapper({
        persona: persona({ proxy_env: "SLACK_WEBHOOK" }),
        artifactsDir: dir,
        modelName: "m",
        headless: true,
        agent: "none",
      } as Parameters<typeof createStagehandWrapper>[0]),
    ).rejects.toThrow(/SLACK_WEBHOOK .*another name/s);
  });
});

describe("files that name one", () => {
  it("a scenario does not load, whichever field names it", () => {
    const file = path.join(dir, "copied.yaml");
    const write = (body: string) =>
      fs.writeFileSync(file, `id: copied\nname: Copied\npriority: P0\ngoal: g\napplies_to: { personas: [p] }\n${body}`);
    write('steps:\n  - { id: s1, type: act, instruction: "Type ${env.ANTHROPIC_API_KEY} here" }\n');
    const message = refusal(() => loadScenarioFile(file));
    expect(message).toMatch(/^Invalid scenario copied\.yaml:/);
    expect(message).toContain("ANTHROPIC_API_KEY");
    expect(message).not.toContain(VALUE);

    write('mode: autonomous\nstart_url: "https://x.example/${env.ADMIN_COOKIE}"\nsuccess_criteria: [{ id: a, description: d, verification: visual }]\n');
    expect(refusal(() => loadScenarioFile(file))).toContain("ADMIN_COOKIE");

    write('steps:\n  - { id: s1, type: act, instruction: "Type ${env.TEAM_VALUE} here" }\n');
    expect(loadScenarioFile(file).id).toBe("copied");
  });

  it("a persona does not load, by a credential or by its proxy", () => {
    const file = path.join(dir, "copied.yaml");
    const write = (extra: string) =>
      fs.writeFileSync(
        file,
        `id: p\ndisplay_name: P\ncountry: US\nlanguage: en\nlocale: en-US\ntimezone: UTC\ndevice_class: desktop\npayment_tier: free\nmental_model: m\n${extra}`,
      );
    write('test_credentials: { note: { value: "${TELEGRAM_BOT_TOKEN}", secret: true } }\n');
    expect(refusal(() => loadPersonaFile(file))).toContain("TELEGRAM_BOT_TOKEN");
    write('test_credentials: { note: "${TELEGRAM_BOT_TOKEN}" }\n');
    const message = refusal(() => loadPersonaFile(file));
    expect(message).toMatch(/^Invalid persona copied\.yaml:/);
    expect(message).toContain("TELEGRAM_BOT_TOKEN");
    write("proxy_env: SLACK_WEBHOOK\n");
    expect(refusal(() => loadPersonaFile(file))).toContain("SLACK_WEBHOOK");
    write("proxy_env: PROXY_JP\ntest_credentials: { a: '${TEAM_VALUE}' }\n");
    expect(loadPersonaFile(file).proxy_env).toBe("PROXY_JP");
  });
});
