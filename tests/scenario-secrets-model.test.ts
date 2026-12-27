/**
 * A scenario's own steps keep their secrets away from the model.
 *
 * A scenario step's `${env.X}` used to be filled with the variable's value
 * before the step's text went to a model: an `act` instruction went to
 * Stagehand, which sent it to the model provider, and the same text went to
 * the instruction rewrite, Stagehand's observe, computer use and the critic.
 * Now the text a model is sent holds a `%X%` placeholder, and the value goes
 * only where no model reads it: Stagehand's `variables`, or the text computer
 * use types. A persona's secret test credential is handled the same way.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Persona, Scenario, Step } from "../src/core/types.js";

const beginChainFor = vi.hoisted(() => vi.fn());
const runCritic = vi.hoisted(() => vi.fn());
const runComputerUseTask = vi.hoisted(() => vi.fn());
const waitForMessage = vi.hoisted(() => vi.fn());
const llmCreate = vi.hoisted(() => vi.fn());

vi.mock("../src/core/net-guard/scope.js", async () => {
  const actual = await vi.importActual<typeof import("../src/core/net-guard/scope.js")>(
    "../src/core/net-guard/scope.js",
  );
  return { ...actual, beginChainFor };
});
vi.mock("../src/core/critic.js", () => ({ runCritic, CriticReplyError: class extends Error {} }));
vi.mock("../src/core/computer-use.js", () => ({ runComputerUseTask }));
vi.mock("../src/core/email.js", async () => ({
  ...(await vi.importActual<typeof import("../src/core/email.js")>("../src/core/email.js")),
  waitForMessage,
}));
vi.mock("../src/core/page-stability.js", () => ({ waitForPageStable: vi.fn(async () => undefined) }));
// The instruction rewrite runs for real against a stand-in model client.
vi.mock("../src/core/llm.js", async () => ({
  ...(await vi.importActual<typeof import("../src/core/llm.js")>("../src/core/llm.js")),
  getAnthropicClient: () => ({ messages: { create: llmCreate } }) as never,
  estimateCost: () => 0,
}));
vi.mock("../src/core/cost-guard.js", async () => ({
  ...(await vi.importActual<typeof import("../src/core/cost-guard.js")>("../src/core/cost-guard.js")),
  getCostGuard: () => ({ checkBudget: () => undefined, recordUsage: () => undefined }),
}));

import { executeStep, type StepContext } from "../src/handlers/index.js";
import {
  substituteTemplateForModel,
  readInterpolatedEnvKeys,
  _resetInterpolatedEnvKeysForTests,
} from "../src/core/scenario.js";
import { stagehandActArgs } from "../src/core/stagehand-wrapper.js";
import { isSecretCredentialName } from "../src/core/url-redaction.js";

const NAME = "PIXELCHECK_SCENARIO_SECRET";
const SECRET = "scenario-secret-value-4f1e";
const PASSWORD = "persona-password-9d2c";

function makeCtx() {
  const goto = vi.fn(async (_url: string, _opts?: unknown) => undefined);
  const act = vi.fn(async (_arg: { action: string; variables?: Record<string, string> }) => ({ success: true }));
  const extract = vi.fn(async (_arg: { instruction: string }) => ({}));
  const observe = vi.fn(async (_arg: { instruction: string }) => []);
  const ctx = {
    page: {
      goto,
      waitForTimeout: vi.fn(async () => undefined),
      url: () => "https://shop.example/",
      evaluate: vi.fn(async () => '<input#password type="password" >'),
    },
    stagehand: { act, extract, observe },
    recorder: {
      screenshot: vi.fn(async () => ({ filepath: "x.png", sha256: "0" })),
      screenshotSegments: vi.fn(async () => ({
        full: { filepath: "x.png", sha256: "0" },
        thumbnail: Buffer.from([1]),
        segments: [],
      })),
      drainConsoleErrors: vi.fn(() => []),
    },
    persona: {
      id: "p",
      display_name: "Persona Name",
      test_credentials: { google_account: "someone@example.test", google_password: PASSWORD },
    } as unknown as Persona,
    scenario: { id: "s", name: "s", mode: "scripted", start_url: "https://shop.example/" } as unknown as Scenario,
    models: { default: "m", critic: "m", computerUse: "m" },
    store: { saved: "stored-value" },
    criticResults: [],
    cost: { value: 0 },
    stripeSecrets: { "stripe.card": "4242" },
    diffResults: [],
  } as unknown as StepContext;
  return { ctx, goto, act, extract, observe };
}

const step = (type: Step["type"], fields: Record<string, unknown>): Step =>
  ({ id: "s1", type, critical: false, critical_review: false, retry: 0, ...fields }) as Step;

const cuDone = { finalText: "done", iterations: 1, costUsd: 0, history: [], reachedLimit: false };

beforeEach(() => {
  vi.stubEnv(NAME, SECRET);
  for (const m of [beginChainFor, runCritic, runComputerUseTask, waitForMessage, llmCreate]) m.mockReset();
  runCritic.mockResolvedValue({ scores: [], issues: [], costUsd: 0 });
  runComputerUseTask.mockResolvedValue(cuDone);
  waitForMessage.mockResolvedValue({ subject: "s", text: "t" });
  llmCreate.mockResolvedValue({
    content: [{ type: "text", text: `Type %${NAME}% into the input with id password` }],
    usage: { input_tokens: 1, output_tokens: 1 },
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a scenario step's ${env.X} and the model", () => {
  it("act: Stagehand's instruction holds a placeholder and its variables hold the value", async () => {
    const { ctx, act } = makeCtx();
    const result = await executeStep(step("act", { instruction: `Type \${env.${NAME}} into the password field` }), ctx);
    expect(result.status).toBe("pass");
    expect(act).toHaveBeenCalledTimes(1);
    expect(act.mock.calls[0]![0]).toEqual({
      action: `Type %${NAME}% into the password field`,
      variables: { [NAME]: SECRET },
    });
  });

  it("act: when Stagehand fails, the rewrite, observe and computer use are sent only the placeholder", async () => {
    const { ctx, act, observe } = makeCtx();
    act.mockRejectedValue(new Error("no element matched"));
    const result = await executeStep(step("act", { instruction: `Fill the password field with \${env.${NAME}}` }), ctx);

    // The model that rewrites a failed instruction.
    expect(llmCreate).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(llmCreate.mock.calls)).not.toContain(SECRET);
    expect(JSON.stringify(llmCreate.mock.calls)).toContain(`%${NAME}%`);

    // Stagehand, first with the instruction and then with each rewrite:
    // the instruction never holds the value, and every call can type it.
    expect(act.mock.calls.length).toBeGreaterThan(1);
    for (const [arg] of act.mock.calls) {
      expect(arg.action).not.toContain(SECRET);
      expect(arg.variables).toEqual({ [NAME]: SECRET });
    }

    // Stagehand's observe, which looks for an element to click.
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe.mock.calls[0]![0].instruction).toBe(`Fill the password field with %${NAME}%`);

    // Computer use: the placeholder in its task, the value only for typing.
    expect(runComputerUseTask).toHaveBeenCalledTimes(1);
    const cu = runComputerUseTask.mock.calls[0]![0] as { task: string; variables?: Record<string, string> };
    expect(cu.task).toBe(`Fill the password field with %${NAME}%`);
    expect(cu.variables).toEqual({ [NAME]: SECRET });

    expect(result.status).toBe("pass");
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("extract and observe: the model is sent the placeholder, not the value", async () => {
    const { ctx, extract, observe } = makeCtx();
    await executeStep(step("extract", { instruction: `Read the row for \${env.${NAME}}` }), ctx);
    await executeStep(step("observe", { instruction: `Find the field for \${env.${NAME}}` }), ctx);
    expect(extract.mock.calls[0]![0].instruction).toBe(`Read the row for %${NAME}%`);
    expect(observe.mock.calls[0]![0].instruction).toBe(`Find the field for %${NAME}%`);
  });

  it("assert_visual: the critic and the computer-use re-review are sent the placeholder, not the value", async () => {
    const { ctx } = makeCtx();
    runCritic.mockResolvedValue({ scores: [{ dimension: "visual_polish", score: 3 }], issues: [], costUsd: 0 });
    await executeStep(
      step("assert_visual", {
        instruction: `Check the page greets \${env.${NAME}}`,
        dimensions: ["visual_polish"],
        critical_review: true,
      }),
      ctx,
    );
    expect(runCritic.mock.calls[0]![0].instruction).toBe(`Check the page greets %${NAME}%`);
    expect(runComputerUseTask).toHaveBeenCalledTimes(1);
    expect(runComputerUseTask.mock.calls[0]![0].task).toContain(`%${NAME}%`);
    expect(JSON.stringify(runComputerUseTask.mock.calls[0]![0])).not.toContain(SECRET);
  });

  it("computer_use: the task holds the placeholder and the value goes only to typing", async () => {
    const { ctx } = makeCtx();
    await executeStep(step("computer_use", { task: `Sign in with \${env.${NAME}}`, max_iterations: 3 }), ctx);
    const cu = runComputerUseTask.mock.calls[0]![0] as { task: string; variables?: Record<string, string> };
    expect(cu.task).toBe(`Sign in with %${NAME}%`);
    expect(cu.variables).toEqual({ [NAME]: SECRET });
  });

  it("a variable that is not set is left as written, with no variables", async () => {
    const { ctx, act } = makeCtx();
    await executeStep(step("act", { instruction: "type ${env.PIXELCHECK_NOT_SET_ANYWHERE}" }), ctx);
    expect(act.mock.calls[0]![0]).toEqual({ action: "type ${env.PIXELCHECK_NOT_SET_ANYWHERE}" });
  });

  it("a step with no secret calls Stagehand as before", async () => {
    const { ctx, act } = makeCtx();
    await executeStep(step("act", { instruction: "click ${store.saved}" }), ctx);
    expect(act.mock.calls[0]![0]).toEqual({ action: "click stored-value" });
  });

  it("visit and check_email, which no model reads, still use the value", async () => {
    const { ctx, goto } = makeCtx();
    await executeStep(step("visit", { url: `https://shop.example/?k=\${env.${NAME}}`, wait_until: "load" }), ctx);
    expect(goto.mock.calls[0]![0]).toBe(`https://shop.example/?k=${SECRET}`);

    ctx.tempInbox = { address: "a@b.example" } as StepContext["tempInbox"];
    await executeStep(step("check_email", { expected_subject_contains: `\${env.${NAME}}`, wait_seconds: 1 }), ctx);
    const matches = waitForMessage.mock.calls[0]![1] as (m: { subject: string; text?: string }) => boolean;
    expect(matches({ subject: `code ${SECRET}` })).toBe(true);
    expect(matches({ subject: `code %${NAME}%` })).toBe(false);
  });

  it("a mail that never came: the error quotes the step as written, not the filled value", async () => {
    const { ctx } = makeCtx();
    ctx.tempInbox = { address: "a@b.example" } as StepContext["tempInbox"];
    waitForMessage.mockResolvedValueOnce(null);
    const result = await executeStep(
      step("check_email", { expected_subject_contains: `Code \${env.${NAME}}`, wait_seconds: 1, critical: true }),
      ctx,
    );
    expect(result.status).toBe("fail");
    expect(result.error).toContain(`Code \${env.${NAME}}`);
    expect(result.error).not.toContain(SECRET);
  });
});

describe("a scenario step's persona templates and the model", () => {
  it("a secret test credential is a placeholder; the account name, display name, store and stripe values are filled", async () => {
    const { ctx, act } = makeCtx();
    await executeStep(
      step("act", {
        instruction:
          "Sign in as ${persona.test_credentials.google_account} with ${persona.test_credentials.google_password}, " +
          "then check ${persona.display_name} ${store.saved} ${stripe.card}",
      }),
      ctx,
    );
    expect(act.mock.calls[0]![0]).toEqual({
      action:
        "Sign in as someone@example.test with %persona.test_credentials.google_password%, " +
        "then check Persona Name stored-value 4242",
      variables: { "persona.test_credentials.google_password": PASSWORD },
    });
  });

  it("the critic is sent a secret test credential's placeholder, not its value", async () => {
    const { ctx } = makeCtx();
    await executeStep(
      step("assert_visual", {
        instruction: "No page shows ${persona.test_credentials.google_password}",
        dimensions: ["visual_polish"],
      }),
      ctx,
    );
    expect(runCritic.mock.calls[0]![0].instruction).toBe(
      "No page shows %persona.test_credentials.google_password%",
    );
  });
});

describe("substituteTemplateForModel", () => {
  it("gives each variable one placeholder, however often it is used", () => {
    const out = substituteTemplateForModel("${env.A} ${env.B} ${env.A}", { env: { A: "alpha-value", B: "beta-value" } });
    expect(out).toEqual({ text: "%A% %B% %A%", variables: { A: "alpha-value", B: "beta-value" } });
  });

  it("records a variable it holds back, so its value still joins the report's redaction patterns", () => {
    _resetInterpolatedEnvKeysForTests();
    substituteTemplateForModel(`\${env.${NAME}}`, { env: { [NAME]: SECRET } });
    expect(readInterpolatedEnvKeys()).toContain(NAME);
  });

  it("gives a second value under the same name a name of its own", () => {
    const out = substituteTemplateForModel("${env.persona.test_credentials.password} ${persona.test_credentials.password}", {
      env: { "persona.test_credentials.password": "from-env" },
      persona: { test_credentials: { password: "from-persona" } },
    });
    expect(out.text).toBe("%persona.test_credentials.password% %persona.test_credentials.password_2%");
    expect(out.variables).toEqual({
      "persona.test_credentials.password": "from-env",
      "persona.test_credentials.password_2": "from-persona",
    });
  });
});

describe("the Stagehand adapter's act", () => {
  it("passes variables to Stagehand as options, and nothing else when there are none", () => {
    expect(stagehandActArgs({ action: "type %A%", variables: { A: "v" } })).toEqual(["type %A%", { variables: { A: "v" } }]);
    expect(stagehandActArgs({ action: "click", variables: {} })).toEqual(["click"]);
    expect(stagehandActArgs({ action: "click" })).toEqual(["click"]);
    expect(stagehandActArgs("click")).toEqual(["click"]);
  });
});

describe("a rewrite of a failed act step", () => {
  it("is not tried when it lost a secret's placeholder", async () => {
    const { ctx, act, observe } = makeCtx();
    act.mockRejectedValue(new Error("no element matched"));
    // The rewrite model drops the placeholder: Stagehand would type something
    // else in its place.
    llmCreate.mockResolvedValue({
      content: [{ type: "text", text: "Type the password into the input with id password" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    const result = await executeStep(step("act", { instruction: `Fill the password field with \${env.${NAME}}` }), ctx);
    expect(llmCreate).toHaveBeenCalledTimes(1);
    expect(act.mock.calls.map(([arg]) => arg.action)).not.toContain("Type the password into the input with id password");
    for (const [arg] of act.mock.calls) expect(arg.action).toContain(`%${NAME}%`);
    // The later layers still run.
    expect(observe).toHaveBeenCalledTimes(1);
    expect(runComputerUseTask).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("pass");
  });

  it("is tried when it kept every placeholder", async () => {
    const { ctx, act } = makeCtx();
    act.mockRejectedValueOnce(new Error("no element matched"));
    const result = await executeStep(step("act", { instruction: `Fill the password field with \${env.${NAME}}` }), ctx);
    expect(act.mock.calls[1]![0]).toEqual({
      action: `Type %${NAME}% into the input with id password`,
      variables: { [NAME]: SECRET },
    });
    expect(result.output).toMatchObject({ method: "instruction_mutation" });
  });
});

describe("a persona credential that is not an account name", () => {
  it("is a placeholder for the model, whatever it is called", () => {
    const out = substituteTemplateForModel(
      "${persona.test_credentials.email} ${persona.test_credentials.pin} ${persona.test_credentials.otp_code}",
      { persona: { test_credentials: { email: "someone@example.test", pin: "4821", otp_code: "552910" } } },
    );
    expect(out.text).toBe("someone@example.test %persona.test_credentials.pin% %persona.test_credentials.otp_code%");
    const said = substituteTemplateForModel("${persona.test_credentials.email} ${persona.test_credentials.pin}", {
      persona: { test_credentials: { email: "someone@example.test", pin: "4821" }, secret_credentials: { email: true, pin: false } },
    });
    expect(said).toEqual({ text: "%persona.test_credentials.email% 4821", variables: { "persona.test_credentials.email": "someone@example.test" } });
    expect(out.variables).toEqual({
      "persona.test_credentials.pin": "4821",
      "persona.test_credentials.otp_code": "552910",
    });
  });
});

describe("isSecretCredentialName", () => {
  it.each([
    "password",
    "google_password",
    "pin",
    "userPin",
    "passcode",
    "passphrase",
    "otp_code",
    "totp",
    "mfa_secret",
    "api_key",
    "apiKey",
    "security_answer",
    "recovery_code",
    "token",
    // A name nobody foresaw.
    "company",
    // An acronym is a word of its own.
    "userAPIKey",
    "emailAPIKey",
    "userPINCode",
    // An account word does not make a secret one an account name.
    "user_pw",
    "email_pw",
    "login_pw",
    "session_id",
    "user_session",
    "login_session",
    "google_account_password",
  ])("%s is secret", (name) => {
    expect(isSecretCredentialName(name)).toBe(true);
  });

  it.each(["google_account", "username", "userName", "email", "emailAddress", "login", "phone", "first_name", "account_id"])(
    "%s names the account",
    (name) => {
      expect(isSecretCredentialName(name)).toBe(false);
    },
  );
});
