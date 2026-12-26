/**
 * What the tools say about their limits, and the one-time note on where
 * page content goes when a tool uses a model.
 *
 * - The `see` and `act` descriptions say each call without a session is a new browser; the
 *   model-backed tools say they need ANTHROPIC_API_KEY; every `headless`
 *   option says `false` needs `pixelcheck install --headed`. No tool
 *   mentions a local model, which none of them uses.
 * - The first successful reply that billed a model call carries the note
 *   as an extra text block, once per PixelCheck home: a marker file
 *   records it. Replies that billed nothing, failed, or came from another
 *   tool leave the marker alone.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  DATA_NOTICE,
  dataNoticeMarkerPath,
  makeDataNotice,
  modelToolNames,
  replyBilledModel,
} from "../src/mcp/data-notice.js";
import { _forgetKnownSecretsForTests, neverShow } from "../src/core/known-secrets.js";
import { ALL_TOOLS, buildDefaultRegistry, finishReply } from "../src/mcp/server.js";
import { errorResult, textResult, type ToolResult } from "../src/mcp/result.js";

const billed = (extra: Record<string, unknown> = {}): ToolResult =>
  textResult(JSON.stringify({ status: "ok", cost_usd: 0.012, ...extra }));
const free = (): ToolResult => textResult(JSON.stringify({ status: "ok", cost_usd: 0 }));
const MODEL = modelToolNames(ALL_TOOLS);

describe("tool descriptions state the limits", () => {
  const registry = buildDefaultRegistry();
  const tool = (name: string) => {
    const t = registry.get(name);
    if (!t) throw new Error(`no tool ${name}`);
    return t;
  };

  it("see and act say a call opens a new browser unless it names a session", () => {
    for (const name of ["see", "act"]) {
      expect(tool(name).description).toContain(
        "Each call opens a new browser, so cookies, logins and page state are not kept between calls, unless it names a `session`.",
      );
    }
  });

  it("say which calls need ANTHROPIC_API_KEY", () => {
    expect(tool("see").description).toContain("No API key needed.");
    expect(tool("act").description).toContain(
      "The `act` and `note` steps need ANTHROPIC_API_KEY; the other steps need no key.",
    );
    // Without a key the AI that calls these does the judging.
    for (const name of ["extract", "judge", "compare", "diagnose"]) {
      expect(tool(name).description, name).toMatch(/\bWithout an API key you\b/);
      expect(tool(name).requires, name).toMatchObject({ apiKeys: [], optionalApiKeys: ["ANTHROPIC_API_KEY"] });
    }
    for (const name of ["audit_url", "explore_url"]) {
      expect(tool(name).description, name).toMatch(/\bNo API key: you do it\b/);
      expect(tool(name).requires, name).toMatchObject({ apiKeys: [], optionalApiKeys: ["ANTHROPIC_API_KEY"] });
    }
  });

  it("every headless option says false needs the full browser", () => {
    const withHeadless = registry
      .list()
      .filter((t) => (t.inputSchema.properties as Record<string, unknown> | undefined)?.headless);
    expect(withHeadless.map((t) => t.name).sort()).toEqual(
      ["act", "compare", "diagnose", "extract", "judge", "see"],
    );
    for (const t of withHeadless) {
      const headless = (t.inputSchema.properties as Record<string, { description?: string }>).headless;
      expect(headless.description, t.name).toContain("`pixelcheck install --headed`");
    }
  });

  it("no tool promises a local model", () => {
    for (const t of registry.list()) {
      const text = JSON.stringify({ d: t.description, s: t.inputSchema });
      expect(text, t.name).not.toMatch(/ollama|PIXELCHECK_LLM_PROVIDER/i);
    }
  });
});

describe("modelToolNames", () => {
  it("is every tool that needs or can use ANTHROPIC_API_KEY, and no other", () => {
    expect([...MODEL].sort()).toEqual(
      ALL_TOOLS.filter((t) => [...t.requires.apiKeys, ...(t.requires.optionalApiKeys ?? [])].includes("ANTHROPIC_API_KEY"))
        .map((t) => t.name)
        .sort(),
    );
    for (const name of ["see", "act", "extract", "judge", "compare", "diagnose", "audit_url", "explore_url", "calibrate_critic"]) {
      expect(MODEL.has(name), name).toBe(true);
    }
    for (const name of ["get_last_report", "list_personas", "list_scenarios", "list_capabilities", "doctor"]) {
      expect(MODEL.has(name), name).toBe(false);
    }
  });
});

describe("replyBilledModel", () => {
  it("is true for a successful model-backed reply with spend", () => {
    expect(replyBilledModel("see", billed(), MODEL)).toBe(true);
    expect(replyBilledModel("extract", billed(), MODEL)).toBe(true);
    expect(
      replyBilledModel("audit_url", textResult(JSON.stringify({ status: "pass", total_cost_usd: 0.4 })), MODEL),
    ).toBe(true);
    expect(
      replyBilledModel(
        "calibrate_critic",
        textResult(JSON.stringify({ passed: true, total_cost_usd: 0.2 })),
        MODEL,
      ),
    ).toBe(true);
  });

  it("is false for a tool that only reports a past audit's cost", () => {
    expect(
      replyBilledModel("get_last_report", textResult(JSON.stringify({ total_cost_usd: 0.4 })), MODEL),
    ).toBe(false);
  });

  it("is false when nothing was billed, the call failed, or the tool sends nothing", () => {
    expect(replyBilledModel("see", free(), MODEL)).toBe(false);
    expect(replyBilledModel("see", { ...billed(), isError: true }, MODEL)).toBe(false);
    expect(replyBilledModel("see", errorResult("see failed: no browser"), MODEL)).toBe(false);
    expect(replyBilledModel("list_personas", billed(), MODEL)).toBe(false);
    expect(replyBilledModel("see", textResult("not json"), MODEL)).toBe(false);
  });
});

describe("the one-time data notice", () => {
  let home: string;
  let marker: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "data-notice-"));
    marker = path.join(home, "notices", "page-content-sent-to-model");
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("names where the content went and that it is shown once", () => {
    expect(DATA_NOTICE).toMatch(/^Note, shown once:/);
    expect(DATA_NOTICE).toContain("the Anthropic API");
    expect(DATA_NOTICE).toContain("ANTHROPIC_API_KEY");
    expect(DATA_NOTICE).toContain("mention this to the user");
  });

  it("lives under the PixelCheck home", () => {
    const before = process.env.PIXELCHECK_HOME;
    process.env.PIXELCHECK_HOME = home;
    try {
      expect(dataNoticeMarkerPath()).toBe(marker);
    } finally {
      if (before === undefined) delete process.env.PIXELCHECK_HOME;
      else process.env.PIXELCHECK_HOME = before;
    }
  });

  it("comes with the first billed reply, then not again", () => {
    const notice = makeDataNotice(MODEL, marker);
    expect(notice("see", billed())).toBe(DATA_NOTICE);
    expect(fs.existsSync(marker)).toBe(true);
    expect(notice("see", billed())).toBeNull();
    expect(notice("judge", billed())).toBeNull();
  });

  it("is not shown again by a later server process", () => {
    expect(makeDataNotice(MODEL, marker)("see", billed())).toBe(DATA_NOTICE);
    expect(makeDataNotice(MODEL, marker)("judge", billed())).toBeNull();
  });

  it("is shown by one of two servers finishing at the same time", () => {
    const a = makeDataNotice(MODEL, marker);
    const b = makeDataNotice(MODEL, marker);
    const shown = [a("see", billed()), b("extract", billed())].filter((n) => n !== null);
    expect(shown).toEqual([DATA_NOTICE]);
  });

  it("waits for a billed reply, and leaves the marker alone until then", () => {
    const notice = makeDataNotice(MODEL, marker);
    expect(notice("see", free())).toBeNull();
    expect(notice("see", { ...billed(), isError: true })).toBeNull();
    expect(notice("list_personas", billed())).toBeNull();
    expect(fs.existsSync(marker)).toBe(false);
    expect(notice("act", billed())).toBe(DATA_NOTICE);
  });

  it("records the time it was shown and nothing that reads as consent", () => {
    makeDataNotice(MODEL, marker)("see", billed());
    const record = JSON.parse(fs.readFileSync(marker, "utf8")) as Record<string, unknown>;
    expect(Object.keys(record)).toEqual(["shown_at"]);
    expect(Number.isNaN(Date.parse(String(record.shown_at)))).toBe(false);
    if (process.platform !== "win32") {
      expect(fs.statSync(marker).mode & 0o777).toBe(0o600);
    }
  });

  it("is shown once per process when the marker cannot be written", () => {
    const readOnly = {
      mkdirSync: (() => {
        throw Object.assign(new Error("read-only"), { code: "EROFS" });
      }) as unknown as typeof fs.mkdirSync,
      openSync: fs.openSync,
      writeSync: fs.writeSync,
      closeSync: fs.closeSync,
    };
    const notice = makeDataNotice(MODEL, marker, readOnly);
    expect(notice("see", billed())).toBe(DATA_NOTICE);
    expect(notice("see", billed())).toBeNull();
  });
});

describe("finishReply", () => {
  it("puts the data notice after the result and the reconnect notice last", () => {
    const r = finishReply("see", billed(), () => "data", () => "reconnect");
    expect(r.content.map((c) => c.text)).toEqual([billed().content[0].text, "data", "reconnect"]);
  });

  it("leaves a reply alone when there is nothing to add", () => {
    const original = free();
    expect(finishReply("see", original, () => null, () => null)).toBe(original);
  });

  it("lets no value of the user's password store through, in the result or in a notice, whatever tool it is", () => {
    neverShow("correct-horse");
    try {
      const r = finishReply("doctor", textResult(JSON.stringify({ title: "correct-horse", n: 1 })), () => "sent correct%2Dhorse", () => null);
      expect(r.content.map((c) => c.text)).toEqual([JSON.stringify({ title: "[REDACTED]", n: 1 }), "sent [REDACTED]"]);
      expect(finishReply("doctor", errorResult("no correct-horse"), () => null, () => null)).toEqual(errorResult("no [REDACTED]"));
    } finally {
      _forgetKnownSecretsForTests();
    }
  });

  it("passes the tool name and reply to the data notice", () => {
    const seen: string[] = [];
    finishReply("extract", billed(), (name, result) => {
      seen.push(`${name}:${replyBilledModel(name, result, MODEL)}`);
      return null;
    }, () => null);
    expect(seen).toEqual(["extract:true"]);
  });
});
