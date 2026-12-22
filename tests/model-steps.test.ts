/**
 * Steps the agent's model writes, in audit_url, explore_url and autonomous
 * scenarios.
 *
 * The model reads the page, so a page can put words in its mouth. A
 * scenario's own steps may use `${env.X}`, `${persona.x}`, `${stripe.x}` and
 * `${store.x}` templates. A model-written step used to get the same
 * substitution: a page that told the model to type `${env.ANTHROPIC_API_KEY}`
 * into a search box got the key. A model-written visit also started a new
 * chain for the network guard, which let it open any port on this machine,
 * and nothing stopped `file://`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Persona, Scenario, Step } from "../src/core/types.js";

const beginChainFor = vi.hoisted(() => vi.fn());
const runCritic = vi.hoisted(() => vi.fn());
const runComputerUseTask = vi.hoisted(() => vi.fn());
const waitForMessage = vi.hoisted(() => vi.fn());

vi.mock("../src/core/net-guard/scope.js", async () => {
  const actual = await vi.importActual<typeof import("../src/core/net-guard/scope.js")>(
    "../src/core/net-guard/scope.js",
  );
  return { ...actual, beginChainFor };
});
vi.mock("../src/core/critic.js", () => ({ runCritic }));
vi.mock("../src/core/computer-use.js", () => ({ runComputerUseTask }));
vi.mock("../src/core/email.js", async () => ({
  ...(await vi.importActual<typeof import("../src/core/email.js")>("../src/core/email.js")),
  waitForMessage,
}));
vi.mock("../src/core/page-stability.js", () => ({ waitForPageStable: vi.fn(async () => undefined) }));

import { executeStep, type StepContext } from "../src/handlers/index.js";

const SECRET = "value-from-the-server-env";

function makeCtx(startUrl = "https://shop.example/", landsOn?: string, fails?: Error): {
  ctx: StepContext;
  goto: ReturnType<typeof vi.fn>;
  act: ReturnType<typeof vi.fn>;
  extract: ReturnType<typeof vi.fn>;
  observe: ReturnType<typeof vi.fn>;
} {
  let current = startUrl;
  const goto = vi.fn(async (u: string) => {
    // A redirect: the page ends up somewhere other than the URL it was given.
    current = u === "about:blank" ? u : (landsOn ?? u);
    if (fails && u !== "about:blank") throw fails;
    return undefined;
  });
  const act = vi.fn(async () => ({ success: true }));
  const extract = vi.fn(async () => ({}));
  const observe = vi.fn(async () => []);
  const ctx = {
    page: { goto, waitForTimeout: vi.fn(async () => undefined), url: () => current },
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
    persona: { id: "p", display_name: "Persona Name" } as Persona,
    scenario: { id: "s", name: "s", mode: "autonomous", start_url: startUrl } as unknown as Scenario,
    models: { default: "m", critic: "m", computerUse: "m" },
    store: { saved: "stored-value" },
    criticResults: [],
    cost: { value: 0 },
    stripeSecrets: { "stripe.card": "4242" },
    diffResults: [],
  } as unknown as StepContext;
  return { ctx, goto, act, extract, observe };
}

const step = <T extends Step["type"]>(type: T, fields: Record<string, unknown>): Step =>
  ({ id: "auto-1", type, critical: false, critical_review: false, retry: 0, ...fields }) as Step;

beforeEach(() => {
  vi.stubEnv("PIXELCHECK_TEST_SECRET", SECRET);
  beginChainFor.mockReset();
  runCritic.mockReset();
  runCritic.mockResolvedValue({ scores: [], issues: [], costUsd: 0 });
  runComputerUseTask.mockReset();
  runComputerUseTask.mockResolvedValue({ success: true, costUsd: 0, actions: [] });
  waitForMessage.mockReset();
  waitForMessage.mockResolvedValue({ subject: "s", text: "t" });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("text in a model-written step", () => {
  const templated = "type ${env.PIXELCHECK_TEST_SECRET} ${persona.display_name} ${store.saved} ${stripe.card}";

  it("act: is used as written", async () => {
    const { ctx, act } = makeCtx();
    await executeStep(step("act", { instruction: templated }), ctx, "model");
    expect(act).toHaveBeenCalledTimes(1);
    expect(act.mock.calls[0]![0].action).toBe(templated);
  });

  it("extract and observe: are used as written", async () => {
    const { ctx, extract, observe } = makeCtx();
    await executeStep(step("extract", { instruction: templated }), ctx, "model");
    await executeStep(step("observe", { instruction: templated }), ctx, "model");
    expect(extract.mock.calls[0]![0].instruction).toBe(templated);
    expect(observe.mock.calls[0]![0].instruction).toBe(templated);
  });

  it("assert_visual: reaches the critic as written", async () => {
    const { ctx } = makeCtx();
    await executeStep(
      step("assert_visual", { instruction: templated, dimensions: ["visual_polish"] }),
      ctx,
      "model",
    );
    expect(runCritic.mock.calls[0]![0].instruction).toBe(templated);
  });

  it("computer_use: the task is used as written", async () => {
    const { ctx } = makeCtx();
    await executeStep(step("computer_use", { task: templated }), ctx, "model");
    expect(runComputerUseTask.mock.calls[0]![0].task).toBe(templated);
  });

  it("check_email: the expected subject and body are used as written", async () => {
    const { ctx } = makeCtx();
    ctx.tempInbox = { address: "a@b.example" } as StepContext["tempInbox"];
    await executeStep(
      step("check_email", { expected_subject_contains: templated, expected_body_contains: templated }),
      ctx,
      "model",
    );
    const matches = waitForMessage.mock.calls[0]![1] as (m: { subject: string; text?: string }) => boolean;
    expect(matches({ subject: templated, text: templated })).toBe(true);
    const filled = `type ${SECRET} Persona Name stored-value 4242`;
    expect(matches({ subject: filled, text: filled })).toBe(false);
  });

  it("a scenario's own step still fills its templates", async () => {
    const { ctx, act } = makeCtx();
    await executeStep(step("act", { instruction: "type ${env.PIXELCHECK_TEST_SECRET}" }), ctx);
    expect(act.mock.calls[0]![0].action).toBe(`type ${SECRET}`);
  });
});

describe("a model-written visit", () => {
  const visit = (url: string): Step => step("visit", { url, wait_until: "domcontentloaded" });

  it("is not filled from the server's environment", async () => {
    const { ctx, goto } = makeCtx();
    const result = await executeStep(visit("https://${env.PIXELCHECK_TEST_SECRET}.example/"), ctx, "model");
    for (const call of goto.mock.calls) expect(String(call[0])).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("opens a web page without starting a new chain", async () => {
    const { ctx, goto } = makeCtx();
    const result = await executeStep(visit("https://93.184.215.14/pricing"), ctx, "model");
    expect(result.status).toBe("pass");
    expect(goto).toHaveBeenCalledWith("https://93.184.215.14/pricing", expect.anything());
    expect(beginChainFor).not.toHaveBeenCalled();
  });

  it("does not open a local file", async () => {
    const { ctx, goto } = makeCtx();
    const result = await executeStep(visit("file:///etc/passwd"), ctx, "model");
    expect(result.status).not.toBe("pass");
    expect(goto).not.toHaveBeenCalled();
  });

  it("does not open a cloud metadata endpoint", async () => {
    const { ctx, goto } = makeCtx();
    const result = await executeStep(visit("http://169.254.169.254/latest/meta-data/"), ctx, "model");
    expect(result.status).not.toBe("pass");
    expect(goto).not.toHaveBeenCalled();
  });

  it("does not open another port on this machine", async () => {
    const { ctx, goto } = makeCtx("http://127.0.0.1:3000/");
    const result = await executeStep(visit("http://127.0.0.1:6379/"), ctx, "model");
    expect(result.status).not.toBe("pass");
    expect(result.error).toContain("http://127.0.0.1:3000");
    expect(goto).not.toHaveBeenCalled();
  });

  it("does not open this machine when the run started elsewhere", async () => {
    const { ctx, goto } = makeCtx("https://shop.example/");
    const result = await executeStep(visit("http://localhost:3000/admin"), ctx, "model");
    expect(result.status).not.toBe("pass");
    expect(goto).not.toHaveBeenCalled();
  });

  it("opens the page the run started on, under another spelling of this machine", async () => {
    const { ctx, goto } = makeCtx("http://127.0.0.1:3000/");
    const result = await executeStep(visit("http://localhost:3000/pricing"), ctx, "model");
    expect(result.status).toBe("pass");
    expect(goto).toHaveBeenCalledWith("http://localhost:3000/pricing", expect.anything());
  });

  it("leaves a page it was redirected to on a metadata endpoint, before anything reads it", async () => {
    const { ctx, goto } = makeCtx("https://shop.example/", "http://169.254.169.254/latest/meta-data/");
    const result = await executeStep(visit("https://93.184.215.14/go"), ctx, "model");
    expect(result.status).not.toBe("pass");
    expect(result.error).toContain("169.254.169.254");
    expect(goto.mock.calls.at(-1)![0]).toBe("about:blank");
  });

  it("leaves a page it was redirected to on another port of this machine", async () => {
    const { ctx, goto } = makeCtx("http://127.0.0.1:3000/", "http://127.0.0.1:6379/");
    const result = await executeStep(visit("http://127.0.0.1:3000/out"), ctx, "model");
    expect(result.status).not.toBe("pass");
    expect(goto.mock.calls.at(-1)![0]).toBe("about:blank");
  });

  it("leaves a refused page even when the navigation timed out on it", async () => {
    const timeout = new Error("page.goto: Timeout 30000ms exceeded.");
    const { ctx, goto } = makeCtx("https://shop.example/", "http://169.254.169.254/latest/meta-data/", timeout);
    const result = await executeStep(visit("https://93.184.215.14/go"), ctx, "model");
    expect(result.status).not.toBe("pass");
    expect(result.error).toContain("169.254.169.254");
    expect(goto.mock.calls.at(-1)![0]).toBe("about:blank");
  });

  it("keeps the navigation's own error when it timed out before the page changed", async () => {
    const timeout = new Error("page.goto: Timeout 30000ms exceeded.");
    const { ctx } = makeCtx("https://shop.example/");
    // The page a click led to earlier, which a model-written visit may not open.
    const goto = vi.fn(async (_url: string) => {
      throw timeout;
    });
    Object.assign(ctx.page, { url: () => "http://127.0.0.1:6379/", goto });
    const result = await executeStep(visit("https://93.184.215.14/slow"), ctx, "model");
    expect(result.status).not.toBe("pass");
    expect(result.error).toContain("Timeout 30000ms exceeded");
    expect(result.error).not.toContain("6379");
    expect(goto.mock.calls.map((c) => c[0])).not.toContain("about:blank");
  });

  /**
   * A page whose navigations a test drives: `respond` emits the final
   * answer to a navigation request, and `navigate` the main frame's
   * commit, as Playwright's "response" and "framenavigated" events do.
   */
  function drivenPage(ctx: StepContext, at: string) {
    const mainFrame = {};
    const listeners: Record<string, Array<(arg: unknown) => void>> = { response: [], framenavigated: [] };
    const state = { current: at };
    const emit = (event: string, arg: unknown) => {
      for (const l of [...listeners[event]!]) l(arg);
    };
    const request = (url: string, redirectedFrom: unknown = null) => ({
      url: () => url,
      isNavigationRequest: () => true,
      frame: () => mainFrame,
      redirectedFrom: () => redirectedFrom,
    });
    Object.assign(ctx.page, {
      url: () => state.current,
      mainFrame: () => mainFrame,
      on: (event: string, l: (arg: unknown) => void) => listeners[event]!.push(l),
      off: (event: string, l: (arg: unknown) => void) => listeners[event]!.splice(listeners[event]!.indexOf(l), 1),
    });
    return {
      state,
      listeners,
      /** The final answer to a request for `url`, redirected there from `from` if given. */
      respond: (url: string, from?: string) =>
        emit("response", { status: () => 200, request: () => request(url, from ? request(from) : null) }),
      navigate: (url: string) => {
        state.current = url;
        emit("framenavigated", mainFrame);
      },
    };
  }

  it("leaves a refused page a redirect committed before the timeout, even at the URL it was on", async () => {
    const { ctx } = makeCtx("https://shop.example/");
    const refused = "http://127.0.0.1:6379/";
    const page = drivenPage(ctx, refused);
    // The visit is redirected back to the refused page the browser was on,
    // which is committed again; then the navigation times out.
    const goto = vi.fn(async (u: string) => {
      if (u === "about:blank") {
        page.state.current = u;
        return undefined;
      }
      page.respond(refused, u);
      page.navigate(refused);
      throw new Error("page.goto: Timeout 30000ms exceeded.");
    });
    Object.assign(ctx.page, { goto });
    const result = await executeStep(visit("https://93.184.215.14/go"), ctx, "model");
    expect(result.status).not.toBe("pass");
    expect(result.error).toContain("6379");
    expect(goto.mock.calls.map((c) => c[0])).toContain("about:blank");
    expect(page.listeners.response).toHaveLength(0);
    expect(page.listeners.framenavigated).toHaveLength(0);
  });

  it("keeps the navigation's own error when the page already open navigated by itself before the timeout", async () => {
    const { ctx } = makeCtx("https://shop.example/");
    const refused = "http://127.0.0.1:6379/";
    const page = drivenPage(ctx, refused);
    // The open page reloads itself while the visit's own request gets no
    // answer; then the navigation times out.
    const goto = vi.fn(async (u: string) => {
      if (u === "about:blank") {
        page.state.current = u;
        return undefined;
      }
      page.respond(refused);
      page.navigate(refused);
      throw new Error("page.goto: Timeout 30000ms exceeded.");
    });
    Object.assign(ctx.page, { goto });
    const result = await executeStep(visit("https://93.184.215.14/slow"), ctx, "model");
    expect(result.status).not.toBe("pass");
    expect(result.error).toContain("Timeout 30000ms exceeded");
    expect(result.error).not.toContain("6379");
    expect(goto.mock.calls.map((c) => c[0])).not.toContain("about:blank");
  });

  it("keeps the navigation's own error when it failed on the browser's error page", async () => {
    const failed = new Error("page.goto: net::ERR_NAME_NOT_RESOLVED at https://nowhere.example/");
    const { ctx, goto } = makeCtx("https://shop.example/", "chrome-error://chromewebdata/", failed);
    const result = await executeStep(visit("https://nowhere.example/"), ctx, "model");
    expect(result.status).not.toBe("pass");
    expect(result.error).toContain("ERR_NAME_NOT_RESOLVED");
    expect(goto.mock.calls.map((c) => c[0])).not.toContain("about:blank");
  });

  it("keeps a page it was redirected to on another public site", async () => {
    const { ctx, goto } = makeCtx("https://shop.example/", "https://93.184.215.15/landing");
    const result = await executeStep(visit("https://93.184.215.14/go"), ctx, "model");
    expect(result.status).toBe("pass");
    expect(goto).toHaveBeenCalledTimes(1);
  });

  it("a scenario's own visit still starts a new chain", async () => {
    const { ctx, goto } = makeCtx("http://127.0.0.1:3000/");
    await executeStep(visit("http://127.0.0.1:4000/"), ctx);
    expect(beginChainFor).toHaveBeenCalledWith(ctx.page, "http://127.0.0.1:4000/");
    expect(goto).toHaveBeenCalled();
  });
});
