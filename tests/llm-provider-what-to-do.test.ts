/**
 * When every provider in the fallback chain fails, the error says what to
 * do about each failure, not only what went wrong. A cancelled call is not
 * reported as every provider failing.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import {
  AllProvidersFailedError,
  AnthropicProvider,
  FallbackLLMProvider,
  OllamaProvider,
  type LLMProvider,
  type LLMProviderName,
} from "../src/core/llm-provider.js";
import { BudgetExceededError } from "../src/core/cost-guard.js";
import { APIUserAbortError } from "@anthropic-ai/sdk";
import { CallCancelledError, runInCallScope } from "../src/core/call-scope.js";

const savedKey = process.env.ANTHROPIC_API_KEY;

beforeEach(() => {
  delete process.env.ANTHROPIC_API_KEY;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = savedKey;
});

/** A provider whose every call fails with `error`. */
function failing(name: LLMProviderName, error: unknown): LLMProvider & { calls: number } {
  const p = {
    name,
    calls: 0,
    async chat(): Promise<never> {
      p.calls++;
      throw error;
    },
    async vision(): Promise<never> {
      p.calls++;
      throw error;
    },
  };
  return p;
}

async function failureOf(chain: LLMProvider[]): Promise<AllProvidersFailedError> {
  const err = await new FallbackLLMProvider(chain)
    .chat([{ role: "user", content: "hi" }])
    .then(
      () => undefined,
      (e: unknown) => e,
    );
  expect(err).toBeInstanceOf(AllProvidersFailedError);
  return err as AllProvidersFailedError;
}

describe("AllProvidersFailedError says what to do", () => {
  it("names the missing key and the Ollama server that is not running", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    const err = await failureOf([new AnthropicProvider(), new OllamaProvider()]);

    expect(err.message).toMatch(/^All LLM providers failed: anthropic: ANTHROPIC_API_KEY not set; ollama: Failed to connect to Ollama at /);
    expect(err.message).toContain("To fix: anthropic: set ANTHROPIC_API_KEY; ollama: start Ollama (`ollama serve`), or set OLLAMA_BASE_URL");
    expect(err.errors.map((e) => e.provider)).toEqual(["anthropic", "ollama"]);
  });

  it("says the key was not accepted when the API answers 401", async () => {
    const rejected = Object.assign(new Error("401 invalid x-api-key"), { status: 401 });
    const err = await failureOf([failing("anthropic", rejected)]);
    expect(err.message).toContain("To fix: anthropic: the Anthropic API did not accept ANTHROPIC_API_KEY; check the key.");
  });

  it("points at doctor for any other Anthropic failure", async () => {
    const overloaded = Object.assign(new Error("529 overloaded"), { status: 529 });
    const err = await failureOf([failing("anthropic", overloaded)]);
    expect(err.message).toContain("To fix: anthropic: run `pixelcheck doctor`");
  });

  it("says to pull the model when Ollama does not have it", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "model 'llama3:latest' not found" }), { status: 404 }),
    );
    const err = await failureOf([new OllamaProvider()]);
    expect(err.message).toContain("To fix: ollama: pull the model first (`ollama pull <model>`)");
  });

  it("adds nothing to an error that already says what to change, or has nothing to add", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("boom", { status: 500 }));
    const budget = new BudgetExceededError("daily-usd", 50, 50);
    const err = await failureOf([failing("anthropic", budget), new OllamaProvider()]);

    expect(err.message).toBe(
      `All LLM providers failed: anthropic: ${budget.message}; ollama: Ollama API error 500: boom`,
    );
  });

  it("ends each part once when an error already ends with a full stop", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    const budget = new BudgetExceededError("daily-usd", 50, 50);
    const err = await failureOf([new OllamaProvider(), failing("anthropic", budget)]);

    expect(budget.message.endsWith(".")).toBe(true);
    expect(err.message).toContain(`${budget.message} To fix: ollama: start Ollama`);
    expect(err.message).not.toContain("..");
  });
});

describe("a cancelled call", () => {
  it("is thrown as the cancel and does not try the next provider", async () => {
    const cancelled = failing("anthropic", new CallCancelledError());
    const next = failing("ollama", new Error("unreachable"));
    const chain = new FallbackLLMProvider([cancelled, next]);

    await expect(chain.chat([{ role: "user", content: "hi" }])).rejects.toBeInstanceOf(CallCancelledError);
    await expect(chain.vision("IMG", "describe")).rejects.toBeInstanceOf(CallCancelledError);
    expect(next.calls).toBe(0);
  });

  it("met at the second provider is thrown as the cancel, not as every provider failing", async () => {
    const chain = new FallbackLLMProvider([
      failing("anthropic", new Error("529 overloaded")),
      failing("ollama", new CallCancelledError()),
    ]);
    await expect(chain.chat([{ role: "user", content: "hi" }])).rejects.toBeInstanceOf(CallCancelledError);
  });

  it("reported by the Anthropic SDK as its own abort is still thrown as the cancel", async () => {
    const controller = new AbortController();
    controller.abort("client cancelled");
    const anthropicFirst = failing("anthropic", new APIUserAbortError());
    const next = failing("ollama", new Error("unreachable"));
    await expect(
      runInCallScope(controller.signal, () =>
        new FallbackLLMProvider([anthropicFirst, next]).chat([{ role: "user", content: "hi" }]),
      ),
    ).rejects.toBeInstanceOf(CallCancelledError);
    expect(next.calls).toBe(0);

    const anthropicLast = new FallbackLLMProvider([
      failing("ollama", new Error("unreachable")),
      failing("anthropic", new APIUserAbortError()),
    ]);
    await expect(
      runInCallScope(controller.signal, () => anthropicLast.vision("IMG", "describe")),
    ).rejects.toBeInstanceOf(CallCancelledError);
  });
});
