/**
 * What the library returns for each tool that replies with a stamped result,
 * with every field a 4.0.1 result could have, so that a test can say what an
 * MCP reply keeps of it. Plain data: no import from src, because
 * tests/fixtures/replies-4.0.1.json was made by giving these same values to
 * the tools of 4.0.1.
 */

/** Where the files of the calls are, in the fixture. */
export const FIXTURE_DIR = "/home/user/.pixelcheck/runs/2026-12-26T10-00-00-000Z-abc123";

const HASH = (letter: string): string => letter.repeat(64);

const shot = (dir: string, name = "screenshot.png", height = 1420) => ({
  path: `${dir}/${name}`,
  sha256: HASH("a"),
  bytes: 48_213,
  width: 1280,
  height,
});

const HEADINGS = ["h1: Dashboard", "h2: Revenue", "h2: Orders"];

const dom = () => ({
  interactive_count: 4,
  headings: [...HEADINGS],
  summary:
    `[Headings]\n${HEADINGS.join("\n")}\n\n[Interactive Elements] (4)\n` +
    '<a href="https://shop.example/orders">"Orders"\n<input#q type="search" placeholder="Search orders">\n' +
    '<button#export type="button">"Export CSV"\n<select#range type="select-one">"Last 30 days" options: 4',
  text_excerpt: "Total revenue this month | $48,210\nOrders | 1,204\nRefunds | 12",
});

const consoleErrors = () => ({
  errors_count: 2,
  errors: [
    { type: "console", text: "Failed to load the logo", timestamp: "2026-12-26T10:00:01.000Z", location: "https://shop.example/app.js:12" },
    { type: "pageerror", text: "total is not defined", timestamp: "2026-12-26T10:00:01.200Z" },
  ],
});

const visual = () => ({
  scored: true,
  rubrics: ["aesthetic"],
  verdicts: [
    { criterion_id: "visual_hierarchy", label: "Visual hierarchy", kind: "aesthetic", score: 8, rationale: "The headline leads.", evidence: ["large headline"] },
    { criterion_id: "contrast", label: "Contrast", kind: "aesthetic", score: 7, rationale: "The footer is pale.", evidence: [] },
  ],
  findings: [
    { severity: "medium", criterion_id: "contrast", description: "Pale footer text.", location: "footer", recommendation: "Darken it." },
  ],
  overall_score: 7.5,
  summary: "Clear, with a pale footer.",
  model: "claude-sonnet-4-6",
  cost_usd: 0.01,
  duration_ms: 4100,
});

const diagnostics = () => ({
  collected_at: "always",
  popups: [{ index: 0, url: "https://pay.example/", title: "Pay", body_text: "Choose a card", closed: false }],
  network: {
    request_count: 3,
    failure_count: 1,
    requests: [
      { url: "https://shop.example/dashboard", method: "GET", resource_type: "document", status: 200, duration_ms: 31, size_bytes: 5120, from_cache: false },
      { url: "https://shop.example/api/orders", method: "GET", resource_type: "fetch", status: 500, duration_ms: 12, size_bytes: 40, from_cache: false },
    ],
    failures: [{ url: "https://tracker.example/pixel", method: "GET", resource_type: "image", error_text: "net::ERR_NAME_NOT_RESOLVED" }],
  },
  cookies: [
    { name: "sid", value: "[REDACTED]", domain: "shop.example", path: "/", expires: -1, http_only: true, secure: true },
    { name: "cart", value: "[REDACTED]", domain: "shop.example", path: "/a path with words", expires: -1, http_only: false, secure: true },
  ],
  storage: { local_storage: { theme: "[REDACTED:4]" }, session_storage: {}, local_storage_keys: 1, session_storage_keys: 0 },
  performance: {
    lcp_ms: 640, cls: 0, inp_ms: null, fcp_ms: 300, ttfb_ms: 20, dom_content_loaded_ms: 500, load_ms: 812,
    resources: { total: 3, script: 1, stylesheet: 0, image: 1, xhr_or_fetch: 1 }, transfer_bytes: 5160, window_ms: 2000,
  },
});

const cacheHit = () => ({ hit: true, age_ms: 5200, key: HASH("c"), cost_saved_usd: 0.02 });

const PAGE = "https://shop.example/dashboard";

const layout = (dir: string) => ({
  viewport_width: 1280,
  scroll_width: 1600,
  horizontal_overflow: true,
  horizontal_scrollable: true,
  viewport_screenshot: shot(dir, "viewport.png", 800),
});

function see(dir: string) {
  return {
    schema_version: "2.1.0",
    url_input: "http://shop.example/",
    url_final: PAGE,
    title: "Dashboard - Demo App",
    loaded_at: "2026-12-26T10:00:00.000Z",
    status: "ok",
    dom: dom(),
    console: consoleErrors(),
    screenshot: shot(dir),
    layout: layout(dir),
    may_still_be_loading: true,
    note: "The dashboard shows revenue and orders.",
    visual_state: "ready",
    key_elements: [{ label: "Export CSV", type: "button", region: "top-right" }],
    persona_id: "see-default-desktop",
    artifacts_dir: dir,
    cost_usd: 0.01,
    duration_ms: 2538,
    cache: cacheHit(),
    diagnostics: diagnostics(),
  };
}

/** The page that was asked for, at the address that was given. */
function seePlain(dir: string) {
  return {
    schema_version: "2.1.0",
    url_input: PAGE,
    url_final: PAGE,
    title: "Dashboard - Demo App",
    loaded_at: "2026-12-26T10:00:00.000Z",
    status: "ok",
    dom: dom(),
    console: { errors_count: 0, errors: [] },
    screenshot: shot(dir),
    layout: { viewport_width: 1280, scroll_width: 1280, horizontal_overflow: false },
    note: null,
    persona_id: "jp-japanese-pro-desktop",
    artifacts_dir: dir,
    cost_usd: 0,
    duration_ms: 1200,
    diagnostics: diagnostics(),
  };
}

function seeFailed(dir: string) {
  return {
    schema_version: "2.1.0",
    url_input: "https://down.example/",
    url_final: "https://down.example/",
    title: "",
    loaded_at: "2026-12-26T10:00:00.000Z",
    status: "error",
    error: "https://down.example/ refused the connection.\nCheck that the server is running.",
    dom: null,
    console: { errors_count: 0, errors: [] },
    screenshot: shot(dir, "error.png"),
    note: null,
    persona_id: "see-default-desktop",
    artifacts_dir: dir,
    cost_usd: 0,
    duration_ms: 90,
    diagnostics: diagnostics(),
  };
}

function act(dir: string) {
  return {
    schema_version: "2.1.0",
    url_input: "http://shop.example/",
    url_final: PAGE,
    title: "Dashboard - Demo App",
    started_at: "2026-12-26T10:00:00.000Z",
    finished_at: "2026-12-26T10:00:03.000Z",
    status: "ok",
    engine: "stagehand",
    steps: [
      { index: 0, type: "fill", status: "ok", duration_ms: 20, output: { value: "jeans" }, cost_usd: 0 },
      { index: 1, type: "click", status: "ok", duration_ms: 30, cost_usd: 0 },
      { index: 2, type: "screenshot", status: "ok", duration_ms: 80, screenshot: shot(dir, "step-2.png"), cost_usd: 0 },
      { index: 3, type: "act", status: "ok", duration_ms: 900, output: { success: true, message: "Clicked", actionDescription: "Click the button" }, cost_usd: 0.004 },
      { index: 4, type: "note", status: "ok", duration_ms: 700, note: "Two orders are late.", cost_usd: 0.005 },
    ],
    dom: dom(),
    console: consoleErrors(),
    screenshot: shot(dir),
    layout: layout(dir),
    may_still_be_loading: true,
    persona_id: "act-default-desktop",
    artifacts_dir: dir,
    cost_usd: 0.009,
    duration_ms: 3000,
    cache: { hit: false, age_ms: 0, key: HASH("d") },
    diagnostics: diagnostics(),
  };
}

function actFailed(dir: string) {
  const message = "Click on #go did not happen: <div class=\"overlay\">Sale</div> is covering it.\nScroll to it, or close what covers it.";
  return {
    ...act(dir),
    url_input: PAGE,
    status: "error",
    error: message.split("\n")[0],
    engine: "playwright",
    steps: [
      { index: 0, type: "fill", status: "ok", duration_ms: 20, cost_usd: 0 },
      { index: 1, type: "click", status: "error", duration_ms: 30_000, error: message, screenshot: shot(dir, "step-1-error.png"), cost_usd: 0 },
      { index: 2, type: "press", status: "skipped", duration_ms: 0, cost_usd: 0 },
    ],
    cost_usd: 0,
    cache: undefined,
  };
}

const CRITERIA = [
  { id: "visual_hierarchy", label: "Visual hierarchy", description: "Whether size, weight and position lead the eye to what matters first.", kind: "aesthetic" },
  { id: "contrast", label: "Contrast", description: "Whether text and controls stand out enough from what is behind them.", kind: "aesthetic" },
];

function judge(dir: string) {
  return {
    schema_version: "2.1.0",
    url_input: "http://shop.example/",
    url_final: PAGE,
    title: "Dashboard - Demo App",
    loaded_at: "2026-12-26T10:00:00.000Z",
    status: "ok",
    rubrics: ["aesthetic"],
    criteria: CRITERIA.map((c) => ({ ...c })),
    verdicts: [
      { criterion_id: "visual_hierarchy", score: 8, rationale: "The headline leads.", evidence: ["large headline"] },
      { criterion_id: "contrast", score: 7, rationale: "The footer is pale.", evidence: [] },
    ],
    findings: [
      { severity: "medium", criterion_id: "contrast", description: "Pale footer text.", location: "footer", recommendation: "Darken it." },
    ],
    overall_score: 7.5,
    summary: "Clear, with a pale footer.",
    dom: dom(),
    console: consoleErrors(),
    screenshot: shot(dir),
    persona_id: "judge-default-desktop",
    artifacts_dir: dir,
    model: "claude-sonnet-4-6",
    cost_usd: 0.02,
    duration_ms: 5200,
    cache: cacheHit(),
    diagnostics: { collected_at: "always", visual: visual() },
  };
}

function judgeFailed(dir: string) {
  return {
    ...judge(dir),
    url_input: PAGE,
    status: "error",
    error: "The model did not answer in time.",
    verdicts: [],
    findings: [],
    overall_score: null,
    summary: null,
    cost_usd: 0,
    cache: undefined,
    diagnostics: {
      collected_at: "always",
      visual: {
        ...visual(), scored: false, skip_reason: "vision_error", verdicts: [], findings: [], overall_score: null, summary: null, cost_usd: 0,
      },
    },
  };
}

function side(dir: string, name: "a" | "b") {
  const judged = { ...judge(`${dir}/${name}`), cache: undefined };
  return {
    url_input: judged.url_input,
    url_final: judged.url_final,
    title: judged.title,
    judge: judged,
    screenshot: judged.screenshot,
    artifacts_dir: judged.artifacts_dir,
  };
}

function compare(dir: string) {
  return {
    schema_version: "2.1.0",
    mode: "double_blind",
    rubrics: ["aesthetic"],
    criteria: CRITERIA.map((c) => ({ ...c })),
    started_at: "2026-12-26T10:00:00.000Z",
    finished_at: "2026-12-26T10:00:21.000Z",
    status: "ok",
    side_a: side(dir, "a"),
    side_b: side(dir, "b"),
    per_criterion: [
      { criterion_id: "visual_hierarchy", score_a: 8, score_b: 8, winner: "tie", rationale: "Both lead with the headline." },
      { criterion_id: "contrast", score_a: 7, score_b: 6, winner: "a", rationale: "The first footer is darker." },
    ],
    overall_winner: "a",
    summary: "The first page is easier to read.",
    artifacts_dir: dir,
    model: "claude-sonnet-4-6",
    cost_usd: 0.06,
    duration_ms: 21_000,
  };
}

function compareFailed(dir: string) {
  return {
    ...compare(dir),
    status: "error",
    error: "The model did not answer in time.",
    per_criterion: [],
    overall_winner: "tie",
    summary: null,
  };
}

function extract(dir: string) {
  return {
    schema_version: "2.1.0",
    url_input: "http://shop.example/",
    url_final: PAGE,
    title: "Dashboard - Demo App",
    loaded_at: "2026-12-26T10:00:00.000Z",
    status: "ok",
    engine: "stagehand",
    data: { revenue: "$48,210", orders: 1204 },
    schema_used: { type: "object", properties: { revenue: { type: "string" }, orders: { type: "integer" } }, required: ["revenue"] },
    instruction_used: "Find the revenue and the number of orders of this month.",
    selector_used: "main",
    dom: dom(),
    console: consoleErrors(),
    screenshot: shot(dir),
    layout: layout(dir),
    may_still_be_loading: true,
    persona_id: "extract-default-desktop",
    artifacts_dir: dir,
    cost_usd: 0.02,
    duration_ms: 6100,
    cache: cacheHit(),
    diagnostics: diagnostics(),
  };
}

function diagnose(dir: string) {
  const counts = { critical: 0, high: 1, medium: 0, low: 0 };
  return {
    schema_version: "2.1.0",
    url_input: "http://shop.example/",
    url_final: PAGE,
    title: "Dashboard - Demo App",
    loaded_at: "2026-12-26T10:00:00.000Z",
    status: "ok",
    executive_summary: "The orders service fails, so the table stays empty.",
    overall_health_score: 71,
    dimension_scores: [{ dimension: "whitebox", score: 71, finding_counts: counts, summary: "One request failed." }],
    findings: [
      {
        id: "orders-500",
        severity: "high",
        confidence: 0.9,
        dimension: "whitebox",
        title: "The orders request fails",
        description: "It answered 500.",
        root_cause: "The server failed.",
        recommendation: "Look at the server's log.",
        evidence_refs: [{ path: "diagnostics.network.requests[1].status", value: "500" }],
        standards_mapping: [],
        affected_location: "orders table",
        effort: "medium",
      },
    ],
    findings_by_dimension: { whitebox: ["orders-500"] },
    screenshot: shot(dir),
    may_still_be_loading: true,
    persona_id: "diagnose-default-desktop",
    artifacts_dir: dir,
    model: "claude-sonnet-4-6",
    cost_usd: 0.03,
    duration_ms: 14_000,
    cache: cacheHit(),
    diagnostics: { ...diagnostics(), visual: visual() },
  };
}

/** One call: the tool, its arguments, and what the library returns for it. */
export interface LibraryCase {
  tool: "see" | "act" | "judge" | "compare" | "extract" | "diagnose" | "audit_url" | "explore_url";
  args: Record<string, unknown>;
  result: Record<string, unknown>;
}

const run = (unit: Record<string, unknown>) => ({
  audit: {
    run_id: "run",
    results: [{ status: "pass_with_issues", issues: [{}, {}], persona_id: "us-english-free-mobile", ...unit }],
    summary: { total_cost_usd: 0.31, critical_issues: 1 },
  },
  executionFailures: [],
  warnings: ["Video recording was skipped: ffmpeg is missing."],
});

export function libraryCases(dir: string = FIXTURE_DIR): Record<string, LibraryCase> {
  const url = PAGE;
  return {
    see: { tool: "see", args: { url }, result: see(dir) },
    see_as_a_persona: { tool: "see", args: { url, persona: "jp-japanese-pro-desktop" }, result: seePlain(dir) },
    see_failed: { tool: "see", args: { url }, result: seeFailed(dir) },
    act: { tool: "act", args: { url, steps: [] }, result: act(dir) },
    act_failed: { tool: "act", args: { url, steps: [] }, result: actFailed(dir) },
    judge: { tool: "judge", args: { url, judge_by: "model" }, result: judge(dir) },
    judge_failed: { tool: "judge", args: { url, judge_by: "model" }, result: judgeFailed(dir) },
    compare: { tool: "compare", args: { a: { url }, b: { url }, judge_by: "model" }, result: compare(dir) },
    compare_failed: { tool: "compare", args: { a: { url }, b: { url }, judge_by: "model" }, result: compareFailed(dir) },
    extract: { tool: "extract", args: { url, judge_by: "model" }, result: extract(dir) },
    diagnose: { tool: "diagnose", args: { url, judge_by: "model" }, result: diagnose(dir) },
    audit_url: { tool: "audit_url", args: { url, judge_by: "model" }, result: run({ scores: [{ dimension: "polish", score: 7, justification: "j" }], overall_score: 7 }) },
    explore_url: {
      tool: "explore_url",
      args: { url, goal: "Find the orders", judge_by: "model" },
      result: run({ agent_summary: { convergence_reason: "goal_met", criteria_met: ["goal_met"], criteria_missed: [], total_actions: 4 } }),
    },
  };
}
