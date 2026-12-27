/**
 * Report localisation — translates the static "skeleton" of every
 * stakeholder-facing report (PDF / trends dashboard / diff report /
 * SPA explorer) into the 5 most-requested languages.
 *
 * What's translated: section headings, table headers, card labels,
 * status / severity badges, disclaimer prose, empty-state messages.
 *
 * What's NOT translated: the audit's own findings (issue descriptions
 * + recommendations come from the LLM in whatever language the user
 * asked the model for); numbers / dates / run ids / cost values; raw
 * scenario / persona ids.
 *
 * Locale support is bounded to the 5 highest-priority markets for
 * v1.0.0:
 *   - en    — English (baseline / fallback)
 *   - zh-CN — Simplified Chinese
 *   - ja    — Japanese
 *   - es    — Spanish
 *   - de    — German
 *
 * Adding a new locale takes a dictionary with every key below and one entry
 * in SUPPORTED_LOCALES. The translations were written and reviewed by AI
 * models; no native speaker has reviewed them yet
 * (docs/translation-review-template.md).
 */

// ─────────────────────────────────────────────────────────────
// Public types
// ─────────────────────────────────────────────────────────────

export const SUPPORTED_LOCALES = [
  "en",
  "zh-CN",
  "ja",
  "es",
  "de",
] as const;

export type Locale = (typeof SUPPORTED_LOCALES)[number];

export const DEFAULT_LOCALE: Locale = "en";

/**
 * Every translation key emitted by any reporter. Adding a new key
 * requires updating all 5 dictionaries below — the `lintTranslations`
 * function (and its unit test) enforces that coverage.
 */
export type TranslationKey = keyof (typeof TRANSLATIONS)["en"];

// ─────────────────────────────────────────────────────────────
// Lookup
// ─────────────────────────────────────────────────────────────

/**
 * Look up a translated string. Falls back to English if the locale is
 * unknown or the key is missing in the requested locale (defensive —
 * lintTranslations() unit test asserts no key is missing).
 *
 * Usage:
 *   t("overall_score", "zh-CN")   → "总评分"
 *   t("overall_score")             → "Overall score" (default en)
 */
export function t(key: TranslationKey, locale: Locale = DEFAULT_LOCALE): string {
  const dict = (TRANSLATIONS as Record<string, Record<string, string>>)[locale];
  if (!dict) return TRANSLATIONS.en[key];
  return dict[key] ?? TRANSLATIONS.en[key];
}

/**
 * Normalise a free-form locale string from the CLI / config to a
 * supported Locale. Falls back to en for unknown / partial inputs.
 *
 *   "zh"     → "zh-CN" (zh-* family normalises to the canonical entry)
 *   "ZH-CN"  → "zh-CN"
 *   "fr"     → "en" (unsupported)
 */
export function normaliseLocale(raw: string | undefined): Locale {
  if (!raw) return DEFAULT_LOCALE;
  const trimmed = raw.trim();
  if (trimmed === "") return DEFAULT_LOCALE;
  // Exact match first (case-sensitive then case-insensitive)
  if ((SUPPORTED_LOCALES as readonly string[]).includes(trimmed)) {
    return trimmed as Locale;
  }
  const lower = trimmed.toLowerCase();
  for (const supported of SUPPORTED_LOCALES) {
    if (supported.toLowerCase() === lower) return supported;
  }
  // Chinese family fallback. Only Simplified-script variants map to our
  // single Chinese dictionary (zh-CN). Traditional-script variants
  // (zh-Hant, zh-TW, zh-HK, zh-MO) read differently — serving them
  // Simplified is a silent mistranslation, so they fall back to en until a
  // Traditional dictionary exists.
  if (lower.startsWith("zh")) {
    const isTraditional =
      lower.startsWith("zh-hant") ||
      lower === "zh-tw" ||
      lower.startsWith("zh-tw-") ||
      lower === "zh-hk" ||
      lower.startsWith("zh-hk-") ||
      lower === "zh-mo" ||
      lower.startsWith("zh-mo-");
    return isTraditional ? DEFAULT_LOCALE : "zh-CN";
  }
  if (lower.startsWith("ja")) return "ja";
  if (lower.startsWith("es")) return "es";
  if (lower.startsWith("de")) return "de";
  if (lower.startsWith("en")) return "en";
  return DEFAULT_LOCALE;
}

/**
 * Returns the list of keys missing from a given locale's dictionary.
 * Used by the i18n unit test to enforce 100% key coverage across all
 * supported locales.
 */
export function lintTranslations(locale: Locale): string[] {
  const enKeys = Object.keys(TRANSLATIONS.en);
  const dict = (TRANSLATIONS as Record<string, Record<string, string>>)[locale] ?? {};
  return enKeys.filter((k) => !(k in dict));
}

/**
 * What a page shows, in the report languages and a few other common ones,
 * while its content is still on the way. The settle step keeps waiting
 * while a visible element's only text is one of these, optionally
 * followed by dots.
 */
export const LOADING_PLACEHOLDER_TEXTS: readonly string[] = [
  "loading",
  "please wait",
  "cargando",
  "carregando",
  "chargement",
  "wird geladen",
  "加载中",
  "載入中",
  "読み込み中",
  "đang tải",
];

// ─────────────────────────────────────────────────────────────
// Translations
//
// Keep keys sorted alphabetically for diff-friendliness. Keep values
// short — most are <30 chars; the disclaimer paragraphs are the only
// long-form entries.
// ─────────────────────────────────────────────────────────────

const en = {
  // Common labels
  after: "After",
  audit_report_title: "AI Browser Audit Report",
  baseline: "(baseline)",
  before: "Before",
  cost: "Cost",
  cost_unit_usd: "USD",
  critical: "critical",
  critical_issues: "Critical issues",
  date_label: "Run date",
  delta: "Delta",
  dimension: "Dimension",
  dimensions: "Dimensions",
  duration: "Duration",
  fail: "fail",
  generated_by: "Generated by PixelCheck",
  high: "high",
  issues: "Issues",
  latest_score: "Latest score",
  low: "low",
  mean_last_30: "Mean last 30",
  mean_last_7: "Mean last 7",
  medium: "medium",
  metric: "Metric",
  no_data: "No data",
  no_issues_found: "No issues found in this run.",
  no_issues_raised: "No issues raised.",
  overall_score: "Overall score",
  pass: "pass",
  pass_with_issues: "pass with issues",
  planned_not_run: "Planned, did not run",
  project_label: "Project",
  recommendation: "Recommendation",
  run_label: "Run",
  scenarios: "Scenarios",
  score: "Score",
  not_scored: "Not scored",
  score_scale: "0–10 scale",
  status: "Status",
  steps: "steps",
  steps_not_passed: "Steps that did not pass",
  tag: "Tag",
  this_run: "(this run)",
  total: "Total",
  total_cost: "Total cost",
  total_issues: "Total issues",
  total_scenarios: "Total scenarios run",
  url_label: "URL",

  // PDF report sections
  pdf_disclaimer:
    "The scores are what an AI made of the pages in single visits. They can differ from one run to the next, they do not replace a review by a person, and they say nothing about parts of the site that were not visited. The evidence (screenshots, and the video and console logs that were recorded) is in audit-explorer.html in the same folder.",
  pdf_findings_subtitle:
    "Sorted by severity. Critical / high issues are blockers; medium / low are improvement opportunities.",
  pdf_methodology_intro:
    "PixelCheck opened the pages in a real browser, set up like the device of each persona, and went through the scenarios from start to finish. The screenshots, page data and console messages recorded on the way are what the scores are based on.",
  pdf_judged_by_model:
    "Anthropic's Claude model then scored the screenshots and the data of the pages against a fixed set of criteria.",
  pdf_judged_by_caller:
    "The AI that called PixelCheck went through the pages itself and scored them against a fixed set of criteria. PixelCheck checked that every issue points to a step that was recorded.",
  pdf_judged_by_nobody: "No AI scored the pages: the steps passed or failed by fixed rules, and an accessibility score, if there is one, is counted from the problems found.",
  pdf_methodology_title: "Methodology",
  pdf_no_scenarios: "No scenarios ran in this audit.",
  pdf_personas_in_run: "Personas in this run",
  pdf_run_id_archival: "Run id",
  pdf_scenario_results_title: "Scenario results",
  pdf_scenarios_in_run: "Scenarios in this run",
  pdf_top_findings_title: "Top findings",
  pdf_wcag_section_title: "WCAG compliance summary",
  pdf_wcag_section_intro:
    "Accessibility violations grouped by WCAG conformance level and Success Criterion. Counts come from the axe-core engine; see the W3C Understanding documents for full criterion descriptions.",
  pdf_wcag_no_a11y:
    "No accessibility issues detected by the assert_a11y step in this run.",
  pdf_wcag_by_level: "By conformance level",
  pdf_wcag_by_principle: "By principle",
  pdf_wcag_by_criterion: "Top violated criteria",
  pdf_wcag_principle_perceivable: "Perceivable",
  pdf_wcag_principle_operable: "Operable",
  pdf_wcag_principle_understandable: "Understandable",
  pdf_wcag_principle_robust: "Robust",
  pdf_wcag_principle_unknown: "Other",
  pdf_wcag_level_unknown: "Unknown",
  pdf_wcag_count_label: "Issues",

  // Trends dashboard sections
  trends_chart_cost_hint:
    "USD spent on AI inference per run. Drift up suggests inefficient scoring or larger scenarios.",
  trends_chart_cost_title: "Cost over time",
  trends_chart_dim_hint:
    "One line per scoring dimension. Spot when a single dimension regresses while the overall stays flat.",
  trends_chart_dim_title: "Per-dimension scores",
  trends_chart_issues_hint:
    "Total issues raised, with critical issues called out. Lower is better.",
  trends_chart_issues_title: "Issues over time",
  trends_chart_pwf_hint:
    "Counts of audit units by status, per run. Tall green bars = consistent runs; growing red = regression.",
  trends_chart_pwf_title: "Pass / Warn / Fail breakdown",
  trends_chart_score_hint: "0–10 scale. Higher is better.",
  trends_chart_score_title: "Overall score",
  trends_empty_state:
    "No audit history found yet. Run `pixelcheck run` to seed the trend dashboard.",
  trends_judged_by_caller: "Judged by the AI that called PixelCheck",
  trends_judged_by_model: "Judged by a model",
  trends_judged_hint: "Drawn apart, since the two do not score alike.",
  trends_persona_hint: "Runs that scored this persona, with its scores only. Passes, issues and cost are counted for whole runs, so they are left out.",
  trends_runs_count_one: "1 run",
  trends_runs_count_other: "{n} runs",
  trends_title: "PixelCheck — Trends",

  // Diff report sections
  diff_cross_project: "Cross-project diff",
  diff_footer_tail: "run ids",
  diff_headline_metrics: "Headline metrics",
  diff_no_changes:
    "No meaningful UX changes detected between these runs.",
  diff_per_dimension_changes: "Per-dimension changes",
  diff_resolved_issues: "Resolved issues",
  diff_title: "AI Browser Audit Diff",
  diff_total_new: "New issues",
  diff_total_resolved: "Resolved issues",

  // Severity / status accessibility (full names — used in
  // hover titles and screen-reader labels). The short forms above
  // (critical / high / medium / low) are the visible badges.
  status_pass_full: "Passed",
  status_warn_full: "Passed with issues",
  status_fail_full: "Failed",
};

const zhCN: Record<keyof typeof en, string> = {
  after: "之后",
  audit_report_title: "AI 浏览器审计报告",
  baseline: "（基准）",
  before: "之前",
  cost: "花费",
  cost_unit_usd: "美元",
  critical: "严重",
  critical_issues: "严重问题",
  date_label: "运行日期",
  delta: "变化",
  dimension: "维度",
  dimensions: "各维度",
  duration: "耗时",
  fail: "失败",
  generated_by: "由 PixelCheck 生成",
  high: "高",
  issues: "问题",
  latest_score: "最新评分",
  low: "低",
  mean_last_30: "近 30 次平均",
  mean_last_7: "近 7 次平均",
  medium: "中",
  metric: "指标",
  no_data: "暂无数据",
  no_issues_found: "本次运行未发现任何问题。",
  no_issues_raised: "未发现问题。",
  overall_score: "总评分",
  pass: "通过",
  pass_with_issues: "通过，但有问题",
  planned_not_run: "计划了但没有运行",
  project_label: "项目",
  recommendation: "建议",
  run_label: "运行",
  scenarios: "场景",
  score: "评分",
  not_scored: "未评分",
  score_scale: "0–10 分制",
  status: "状态",
  steps: "步骤",
  steps_not_passed: "未通过的步骤",
  tag: "标签",
  this_run: "（本次）",
  total: "总计",
  total_cost: "总花费",
  total_issues: "问题总数",
  total_scenarios: "总场景数",
  url_label: "网址",

  pdf_disclaimer:
    "分数是 AI 根据每次访问看到的内容作出的判断。同一个网站再评一次，分数可能不同；它不能代替人工检查，也不说明没有走到的页面有没有问题。完整的证据（截图，以及录下来的视频和控制台日志）在同一个文件夹的 audit-explorer.html 里，用浏览器打开就能看。",
  pdf_findings_subtitle: "按严重程度排序。标为“严重”和“高”的应先修复，标为“中”和“低”的是可以改进的地方。",
  pdf_methodology_intro: "PixelCheck 在真实的浏览器里打开页面，按每个模拟用户的设备来设置浏览器，然后把每个场景从头到尾走一遍。过程中录下的截图、页面数据和控制台信息，就是后面打分和核对的依据。",
  pdf_judged_by_model: "之后由 Anthropic 的 Claude 模型按一套固定的标准，给截图和页面数据打分。",
  pdf_judged_by_caller: "页面由调用 PixelCheck 的 AI 自己走了一遍，并按一套固定的标准打分。PixelCheck 核对过，每个问题都对应一个有记录的步骤。",
  pdf_judged_by_nobody: "没有 AI 给页面打分：步骤是否通过由固定规则判断；如果有无障碍分数，它是按发现的问题数量算出来的。",
  pdf_methodology_title: "方法说明",
  pdf_no_scenarios: "本次审计未运行任何场景。",
  pdf_personas_in_run: "本次运行的模拟用户",
  pdf_run_id_archival: "运行 ID",
  pdf_scenario_results_title: "场景结果",
  pdf_scenarios_in_run: "本次运行的场景",
  pdf_top_findings_title: "主要问题",
  pdf_wcag_section_title: "WCAG 合规摘要",
  pdf_wcag_section_intro: "无障碍问题按 WCAG 的一致性级别和成功标准分组。数量由 axe-core 引擎统计；每条标准的完整说明见 W3C 的 Understanding 文档。",
  pdf_wcag_no_a11y: "本次运行的 assert_a11y 步骤未检测到无障碍问题。",
  pdf_wcag_by_level: "按一致性级别",
  pdf_wcag_by_principle: "按四大原则",
  pdf_wcag_by_criterion: "问题最多的标准",
  pdf_wcag_principle_perceivable: "可感知",
  pdf_wcag_principle_operable: "可操作",
  pdf_wcag_principle_understandable: "可理解",
  pdf_wcag_principle_robust: "健壮",
  pdf_wcag_principle_unknown: "其他",
  pdf_wcag_level_unknown: "未知",
  pdf_wcag_count_label: "问题数",

  trends_chart_cost_hint: "每次运行花在 AI 上的钱（美元）。持续上升，说明评分变得更费，或者场景变大了。",
  trends_chart_cost_title: "花费趋势",
  trends_chart_dim_hint: "每个评分维度一条线。能看出总评分没变、但某一个维度变差的情况。",
  trends_chart_dim_title: "各维度评分",
  trends_chart_issues_hint: "发现的问题总数，严重问题单独标出。越少越好。",
  trends_chart_issues_title: "问题数趋势",
  trends_chart_pwf_hint: "每次运行里，各种状态的审计单元各有多少。绿条一直高，说明稳定；红条变多，说明变差了。",
  trends_chart_pwf_title: "通过 / 有问题 / 失败的分布",
  trends_chart_score_hint: "0–10 分制。越高越好。",
  trends_chart_score_title: "总评分",
  trends_empty_state: "尚无审计历史。运行 `pixelcheck run` 后再来查看趋势。",
  trends_judged_by_caller: "由调用 PixelCheck 的 AI 判断",
  trends_judged_by_model: "由模型判断",
  trends_judged_hint: "两种来源给分的松紧不一样，不能放在一起比，所以分开画。",
  trends_persona_hint: "只列出给这个模拟用户打过分的运行，分数也只算这个用户的。通过数、问题数和花费按整次运行统计，所以不在这里显示。",
  trends_runs_count_one: "1 次运行",
  trends_runs_count_other: "{n} 次运行",
  trends_title: "PixelCheck — 趋势",

  diff_cross_project: "跨项目对比",
  diff_footer_tail: "运行 ID",
  diff_headline_metrics: "关键指标",
  diff_no_changes: "两次运行之间没有发现明显的体验变化。",
  diff_per_dimension_changes: "各维度变化",
  diff_resolved_issues: "已解决问题",
  diff_title: "AI 浏览器审计对比",
  diff_total_new: "新增问题",
  diff_total_resolved: "已解决问题",

  status_pass_full: "已通过",
  status_warn_full: "通过，但有问题",
  status_fail_full: "失败",
};

const ja: Record<keyof typeof en, string> = {
  after: "後",
  audit_report_title: "AIブラウザ監査レポート",
  baseline: "（ベースライン）",
  before: "前",
  cost: "コスト",
  cost_unit_usd: "USD",
  critical: "致命的",
  critical_issues: "致命的な問題",
  date_label: "実行日",
  delta: "差分",
  dimension: "評価項目",
  dimensions: "評価項目",
  duration: "所要時間",
  fail: "不合格",
  generated_by: "PixelCheck により生成",
  high: "高",
  issues: "問題",
  latest_score: "最新スコア",
  low: "低",
  mean_last_30: "直近30回平均",
  mean_last_7: "直近7回平均",
  medium: "中",
  metric: "指標",
  no_data: "データなし",
  no_issues_found: "今回の実行では問題は見つかりませんでした。",
  no_issues_raised: "問題は見つかりませんでした。",
  overall_score: "総合スコア",
  pass: "合格",
  pass_with_issues: "合格（問題あり）",
  planned_not_run: "予定していたが実行しなかった数",
  project_label: "プロジェクト",
  recommendation: "改善案",
  run_label: "実行",
  scenarios: "シナリオ",
  score: "スコア",
  not_scored: "未評価",
  score_scale: "10点満点",
  status: "ステータス",
  steps: "ステップ",
  steps_not_passed: "合格しなかったステップ",
  tag: "タグ",
  this_run: "（今回）",
  total: "合計",
  total_cost: "総コスト",
  total_issues: "問題の総数",
  total_scenarios: "実行したシナリオ数",
  url_label: "URL",

  pdf_disclaimer:
    "スコアは、1回ごとの訪問で見えた内容をもとに AI が判断したものです。実行のたびに変わることがあり、人によるレビューに代わるものではありません。また、訪問していない部分については何も示していません。根拠となる記録（スクリーンショットと、記録した動画・コンソールログ）は、同じフォルダーの audit-explorer.html で確認できます。",
  pdf_findings_subtitle: "深刻度の高い順に並べています。「致命的」と「高」は優先して修正すべき問題、「中」と「低」は改善の余地がある点です。",
  pdf_methodology_intro: "PixelCheck は実際のブラウザーでページを開き、各ペルソナの端末に合わせてブラウザーを設定したうえで、シナリオを最初から最後まで実行しました。その間に記録したスクリーンショット、ページのデータ、コンソールのメッセージが採点の根拠になります。",
  pdf_judged_by_model: "その後、Anthropic の Claude モデルが、決められた基準に沿ってスクリーンショットとページのデータを採点しました。",
  pdf_judged_by_caller: "PixelCheck を呼び出した AI が自らページを操作し、決められた基準に沿って採点しました。すべての問題が記録済みのステップに対応していることは、PixelCheck が確認しています。",
  pdf_judged_by_nobody: "AI による採点は行っていません。ステップの合否は決められたルールで判定し、アクセシビリティのスコアがある場合は、見つかった問題の数から計算しています。",
  pdf_methodology_title: "評価方法",
  pdf_no_scenarios: "この監査ではシナリオが実行されませんでした。",
  pdf_personas_in_run: "今回のペルソナ",
  pdf_run_id_archival: "実行ID",
  pdf_scenario_results_title: "シナリオ結果",
  pdf_scenarios_in_run: "今回のシナリオ",
  pdf_top_findings_title: "主な問題",
  pdf_wcag_section_title: "WCAG 適合状況の概要",
  pdf_wcag_section_intro: "アクセシビリティの問題を、WCAG の適合レベルと達成基準ごとにまとめました。件数は axe-core によるものです。各基準の詳しい説明は、W3C の Understanding 文書をご覧ください。",
  pdf_wcag_no_a11y: "今回の assert_a11y ステップでは、アクセシビリティの問題は見つかりませんでした。",
  pdf_wcag_by_level: "適合レベル別",
  pdf_wcag_by_principle: "原則別",
  pdf_wcag_by_criterion: "問題の多い達成基準",
  pdf_wcag_principle_perceivable: "知覚可能",
  pdf_wcag_principle_operable: "操作可能",
  pdf_wcag_principle_understandable: "理解可能",
  pdf_wcag_principle_robust: "堅牢",
  pdf_wcag_principle_unknown: "その他",
  pdf_wcag_level_unknown: "不明",
  pdf_wcag_count_label: "件数",

  trends_chart_cost_hint: "1回の実行で AI に使った費用（USD）。上がり続けている場合は、採点の効率が落ちたか、シナリオが大きくなったことが考えられます。",
  trends_chart_cost_title: "コストの推移",
  trends_chart_dim_hint: "評価項目ごとの推移です。総合スコアが変わらなくても、特定の項目だけが悪化していることに気づけます。",
  trends_chart_dim_title: "評価項目別スコア",
  trends_chart_issues_hint: "問題の総数です。致命的な問題は別に示しています。少ないほど良好です。",
  trends_chart_issues_title: "問題数の推移",
  trends_chart_pwf_hint: "実行ごとの、ステータス別のユニット数です。緑が高いまま続けば安定、赤が増えていれば悪化しています。",
  trends_chart_pwf_title: "合格 / 問題あり / 不合格の内訳",
  trends_chart_score_hint: "10点満点。高いほど良好です。",
  trends_chart_score_title: "総合スコア",
  trends_empty_state: "監査履歴がまだありません。`pixelcheck run` を実行してから再度ご覧ください。",
  trends_judged_by_caller: "PixelCheck を呼び出した AI による判定",
  trends_judged_by_model: "モデルによる判定",
  trends_judged_hint: "採点の基準が異なるため、分けて表示しています。",
  trends_persona_hint: "このペルソナを採点した実行のみを、このペルソナのスコアだけで表示しています。合否・問題数・コストは実行全体の集計のため省いています。",
  trends_runs_count_one: "1回の実行",
  trends_runs_count_other: "{n}回の実行",
  trends_title: "PixelCheck — トレンド",

  diff_cross_project: "プロジェクト間の比較",
  diff_footer_tail: "実行ID",
  diff_headline_metrics: "主要指標",
  diff_no_changes: "2つの実行の間に、目立った UX の変化は見つかりませんでした。",
  diff_per_dimension_changes: "評価項目別の変化",
  diff_resolved_issues: "解決した問題",
  diff_title: "AIブラウザ監査の比較",
  diff_total_new: "新しい問題",
  diff_total_resolved: "解決した問題",

  status_pass_full: "合格",
  status_warn_full: "合格（問題あり）",
  status_fail_full: "不合格",
};

const es: Record<keyof typeof en, string> = {
  after: "Después",
  audit_report_title: "Informe de auditoría web con IA",
  baseline: "(referencia)",
  before: "Antes",
  cost: "Coste",
  cost_unit_usd: "USD",
  critical: "crítica",
  critical_issues: "Incidencias críticas",
  date_label: "Fecha de ejecución",
  delta: "Variación",
  dimension: "Dimensión",
  dimensions: "Dimensiones",
  duration: "Duración",
  fail: "no aprobado",
  generated_by: "Generado por PixelCheck",
  high: "alta",
  issues: "Incidencias",
  latest_score: "Última puntuación",
  low: "baja",
  mean_last_30: "Media de los últimos 30",
  mean_last_7: "Media de los últimos 7",
  medium: "media",
  metric: "Métrica",
  no_data: "Sin datos",
  no_issues_found: "No se han detectado incidencias en esta ejecución.",
  no_issues_raised: "No se detectaron incidencias.",
  overall_score: "Puntuación general",
  pass: "aprobado",
  pass_with_issues: "aprobado con incidencias",
  planned_not_run: "Previstos que no se ejecutaron",
  project_label: "Proyecto",
  recommendation: "Recomendación",
  run_label: "Ejecución",
  scenarios: "Escenarios",
  score: "Puntuación",
  not_scored: "Sin puntuación",
  score_scale: "Escala 0–10",
  status: "Estado",
  steps: "pasos",
  steps_not_passed: "Pasos que no se superaron",
  tag: "Etiqueta",
  this_run: "(esta ejecución)",
  total: "Total",
  total_cost: "Coste total",
  total_issues: "Total de incidencias",
  total_scenarios: "Escenarios ejecutados",
  url_label: "URL",

  pdf_disclaimer:
    "Las puntuaciones son la valoración que hace una IA de lo que vio en cada visita. Pueden variar de una ejecución a otra, no sustituyen la revisión de una persona y no dicen nada de las partes del sitio que no se visitaron. Las pruebas (capturas, y el vídeo y los registros de consola que se hayan grabado) están en audit-explorer.html, en la misma carpeta.",
  pdf_findings_subtitle:
    "Ordenadas por gravedad. Las incidencias críticas y altas deben corregirse primero; las medias y bajas son oportunidades de mejora.",
  pdf_methodology_intro:
    "PixelCheck abrió las páginas en un navegador real, configurado como el dispositivo de cada perfil, y recorrió los escenarios de principio a fin. Las capturas, los datos de las páginas y los mensajes de consola registrados por el camino son la base de las puntuaciones.",
  pdf_judged_by_model:
    "Después, el modelo Claude de Anthropic puntuó las capturas y los datos de las páginas según unos criterios fijos.",
  pdf_judged_by_caller:
    "La propia IA que llamó a PixelCheck recorrió las páginas y las puntuó según unos criterios fijos. PixelCheck comprobó que cada incidencia remite a un paso registrado.",
  pdf_judged_by_nobody: "Ninguna IA puntuó las páginas: los pasos se aprobaron o fallaron según reglas fijas, y la puntuación de accesibilidad, si la hay, se calcula a partir de los problemas encontrados.",
  pdf_methodology_title: "Metodología",
  pdf_no_scenarios: "No se ejecutó ningún escenario en esta auditoría.",
  pdf_personas_in_run: "Perfiles en esta ejecución",
  pdf_run_id_archival: "ID de ejecución",
  pdf_scenario_results_title: "Resultados por escenario",
  pdf_scenarios_in_run: "Escenarios en esta ejecución",
  pdf_top_findings_title: "Incidencias principales",
  pdf_wcag_section_title: "Resumen de cumplimiento WCAG",
  pdf_wcag_section_intro:
    "Incidencias de accesibilidad agrupadas por nivel de conformidad y criterio de conformidad de las WCAG. Los recuentos provienen del motor axe-core; la descripción completa de cada criterio está en los documentos Understanding del W3C.",
  pdf_wcag_no_a11y:
    "El paso assert_a11y no detectó incidencias de accesibilidad en esta ejecución.",
  pdf_wcag_by_level: "Por nivel de conformidad",
  pdf_wcag_by_principle: "Por principio",
  pdf_wcag_by_criterion: "Criterios con más incidencias",
  pdf_wcag_principle_perceivable: "Perceptible",
  pdf_wcag_principle_operable: "Operable",
  pdf_wcag_principle_understandable: "Comprensible",
  pdf_wcag_principle_robust: "Robusto",
  pdf_wcag_principle_unknown: "Otros",
  pdf_wcag_level_unknown: "Desconocido",
  pdf_wcag_count_label: "Incidencias",

  trends_chart_cost_hint:
    "Dólares gastados en IA por ejecución. Si no deja de subir, la puntuación se ha vuelto menos eficiente o los escenarios son más grandes.",
  trends_chart_cost_title: "Evolución del coste",
  trends_chart_dim_hint: "Una línea por dimensión. Permite ver si una dimensión empeora aunque la puntuación general no cambie.",
  trends_chart_dim_title: "Puntuaciones por dimensión",
  trends_chart_issues_hint: "Total de incidencias, con las críticas destacadas. Cuantas menos, mejor.",
  trends_chart_issues_title: "Evolución de las incidencias",
  trends_chart_pwf_hint:
    "Número de unidades de auditoría por estado en cada ejecución. Barras verdes altas: resultados estables; más rojo: empeora.",
  trends_chart_pwf_title: "Distribución: aprobado / con incidencias / no aprobado",
  trends_chart_score_hint: "Escala 0–10. Cuanto más alto, mejor.",
  trends_chart_score_title: "Puntuación general",
  trends_empty_state: "Aún no hay historial de auditorías. Ejecute `pixelcheck run` para empezar a ver tendencias.",
  trends_judged_by_caller: "Evaluado por la IA que llamó a PixelCheck",
  trends_judged_by_model: "Evaluado por un modelo",
  trends_judged_hint: "Se muestran por separado porque sus puntuaciones no son comparables.",
  trends_persona_hint:
    "Solo las ejecuciones que puntuaron este perfil, con sus propias puntuaciones. Los resultados, las incidencias y el coste se cuentan por ejecución completa, por lo que no se muestran.",
  trends_runs_count_one: "1 ejecución",
  trends_runs_count_other: "{n} ejecuciones",
  trends_title: "PixelCheck — Tendencias",

  diff_cross_project: "Comparación entre proyectos",
  diff_footer_tail: "IDs de ejecución",
  diff_headline_metrics: "Métricas principales",
  diff_no_changes: "No se detectaron cambios relevantes en la experiencia de usuario entre estas ejecuciones.",
  diff_per_dimension_changes: "Cambios por dimensión",
  diff_resolved_issues: "Incidencias resueltas",
  diff_title: "Comparación de auditorías web con IA",
  diff_total_new: "Nuevas incidencias",
  diff_total_resolved: "Incidencias resueltas",

  status_pass_full: "Aprobado",
  status_warn_full: "Aprobado con incidencias",
  status_fail_full: "No aprobado",
};

const de: Record<keyof typeof en, string> = {
  after: "Nachher",
  audit_report_title: "KI-Browser-Audit-Bericht",
  baseline: "(Referenz)",
  before: "Vorher",
  cost: "Kosten",
  cost_unit_usd: "USD",
  critical: "kritisch",
  critical_issues: "Kritische Probleme",
  date_label: "Datum des Laufs",
  delta: "Änderung",
  dimension: "Dimension",
  dimensions: "Dimensionen",
  duration: "Dauer",
  fail: "nicht bestanden",
  generated_by: "Erstellt mit PixelCheck",
  high: "hoch",
  issues: "Probleme",
  latest_score: "Letzte Punktzahl",
  low: "niedrig",
  mean_last_30: "Mittel der letzten 30",
  mean_last_7: "Mittel der letzten 7",
  medium: "mittel",
  metric: "Kennzahl",
  no_data: "Keine Daten",
  no_issues_found: "In diesem Lauf wurden keine Probleme gefunden.",
  no_issues_raised: "Keine Probleme festgestellt.",
  overall_score: "Gesamtpunktzahl",
  pass: "bestanden",
  pass_with_issues: "bestanden mit Problemen",
  planned_not_run: "Geplant, aber nicht ausgeführt",
  project_label: "Projekt",
  recommendation: "Empfehlung",
  run_label: "Lauf",
  scenarios: "Szenarien",
  score: "Punktzahl",
  not_scored: "Nicht bewertet",
  score_scale: "Skala 0–10",
  status: "Status",
  steps: "Schritte",
  steps_not_passed: "Nicht bestandene Schritte",
  tag: "Kennzeichnung",
  this_run: "(dieser Lauf)",
  total: "Gesamt",
  total_cost: "Gesamtkosten",
  total_issues: "Probleme insgesamt",
  total_scenarios: "Ausgeführte Szenarien",
  url_label: "URL",

  pdf_disclaimer:
    "Die Punktzahlen geben wieder, wie eine KI die Seiten bei einzelnen Besuchen beurteilt hat. Sie können von Lauf zu Lauf abweichen, ersetzen keine Prüfung durch einen Menschen und sagen nichts über Teile der Website aus, die nicht besucht wurden. Die Belege (Screenshots sowie aufgezeichnete Videos und Konsolenprotokolle) finden Sie in audit-explorer.html im selben Ordner.",
  pdf_findings_subtitle:
    "Nach Schweregrad sortiert. Probleme der Stufen „kritisch“ und „hoch“ sollten zuerst behoben werden; „mittel“ und „niedrig“ sind Verbesserungsmöglichkeiten.",
  pdf_methodology_intro:
    "PixelCheck hat die Seiten in einem echten Browser geöffnet, der wie das Gerät der jeweiligen Persona eingerichtet war, und die Szenarien von Anfang bis Ende durchlaufen. Die dabei aufgezeichneten Screenshots, Seitendaten und Konsolenmeldungen sind die Grundlage der Punktzahlen.",
  pdf_judged_by_model:
    "Danach hat das Modell Claude von Anthropic die Screenshots und die Daten der Seiten nach festen Kriterien bewertet.",
  pdf_judged_by_caller:
    "Die KI, die PixelCheck aufgerufen hat, ist die Seiten selbst durchgegangen und hat sie nach festen Kriterien bewertet. PixelCheck hat geprüft, dass jedes Problem auf einen aufgezeichneten Schritt verweist.",
  pdf_judged_by_nobody: "Keine KI hat die Seiten bewertet: Die Schritte wurden nach festen Regeln bestanden oder nicht, und die Punktzahl für Barrierefreiheit, falls vorhanden, ergibt sich aus den gefundenen Problemen.",
  pdf_methodology_title: "Methodik",
  pdf_no_scenarios: "In diesem Audit wurden keine Szenarien ausgeführt.",
  pdf_personas_in_run: "Personas in diesem Lauf",
  pdf_run_id_archival: "Lauf-ID",
  pdf_scenario_results_title: "Szenario-Ergebnisse",
  pdf_scenarios_in_run: "Szenarien in diesem Lauf",
  pdf_top_findings_title: "Wichtigste Probleme",
  pdf_wcag_section_title: "WCAG-Konformitätsübersicht",
  pdf_wcag_section_intro:
    "Probleme bei der Barrierefreiheit, gruppiert nach WCAG-Konformitätsstufe und Erfolgskriterium. Die Anzahl stammt von axe-core; die vollständigen Beschreibungen der Kriterien stehen in den Understanding-Dokumenten des W3C.",
  pdf_wcag_no_a11y: "Der Schritt assert_a11y hat in diesem Lauf keine Probleme bei der Barrierefreiheit gefunden.",
  pdf_wcag_by_level: "Nach Konformitätsstufe",
  pdf_wcag_by_principle: "Nach Prinzip",
  pdf_wcag_by_criterion: "Kriterien mit den meisten Problemen",
  pdf_wcag_principle_perceivable: "Wahrnehmbar",
  pdf_wcag_principle_operable: "Bedienbar",
  pdf_wcag_principle_understandable: "Verständlich",
  pdf_wcag_principle_robust: "Robust",
  pdf_wcag_principle_unknown: "Sonstige",
  pdf_wcag_level_unknown: "Unbekannt",
  pdf_wcag_count_label: "Probleme",

  trends_chart_cost_hint:
    "Ausgaben für KI in USD pro Lauf. Steigen sie dauerhaft, ist die Bewertung aufwendiger geworden oder die Szenarien sind größer.",
  trends_chart_cost_title: "Kosten im Zeitverlauf",
  trends_chart_dim_hint:
    "Eine Linie pro Dimension. So fällt auf, wenn eine Dimension schlechter wird, während die Gesamtpunktzahl gleich bleibt.",
  trends_chart_dim_title: "Punkte pro Dimension",
  trends_chart_issues_hint: "Alle gefundenen Probleme, kritische gesondert hervorgehoben. Weniger ist besser.",
  trends_chart_issues_title: "Probleme im Zeitverlauf",
  trends_chart_pwf_hint:
    "Anzahl der Audit-Einheiten je Status und Lauf. Dauerhaft hohe grüne Balken: stabil; mehr Rot: es wird schlechter.",
  trends_chart_pwf_title: "Verteilung: bestanden / mit Problemen / nicht bestanden",
  trends_chart_score_hint: "Skala 0–10. Höher ist besser.",
  trends_chart_score_title: "Gesamtpunktzahl",
  trends_empty_state: "Noch keine früheren Audits. Führen Sie `pixelcheck run` aus, um hier Trends zu sehen.",
  trends_judged_by_caller: "Beurteilt von der KI, die PixelCheck aufgerufen hat",
  trends_judged_by_model: "Beurteilt von einem Modell",
  trends_judged_hint: "Getrennt dargestellt, da die Bewertungen nicht vergleichbar sind.",
  trends_persona_hint: "Nur Läufe, in denen diese Persona bewertet wurde, mit ihren eigenen Punkten. Ergebnisse, Probleme und Kosten werden für ganze Läufe gezählt und deshalb hier weggelassen.",
  trends_runs_count_one: "1 Lauf",
  trends_runs_count_other: "{n} Läufe",
  trends_title: "PixelCheck — Trends",

  diff_cross_project: "Projektübergreifender Vergleich",
  diff_footer_tail: "Lauf-IDs",
  diff_headline_metrics: "Wichtigste Kennzahlen",
  diff_no_changes: "Zwischen diesen Läufen wurden keine nennenswerten Änderungen der Nutzererfahrung festgestellt.",
  diff_per_dimension_changes: "Änderungen pro Dimension",
  diff_resolved_issues: "Behobene Probleme",
  diff_title: "KI-Browser-Audit-Vergleich",
  diff_total_new: "Neue Probleme",
  diff_total_resolved: "Behobene Probleme",

  status_pass_full: "Bestanden",
  status_warn_full: "Bestanden mit Problemen",
  status_fail_full: "Nicht bestanden",
};

const TRANSLATIONS = {
  en,
  "zh-CN": zhCN,
  ja,
  es,
  de,
} as const;

/**
 * Format a count with locale-aware pluralisation. Used for "{n} runs"
 * shown in the trends dashboard header.
 *
 *   formatRunsCount(1, "en")     → "1 run"
 *   formatRunsCount(3, "en")     → "3 runs"
 *   formatRunsCount(1, "zh-CN")  → "1 次运行"
 *   formatRunsCount(3, "zh-CN")  → "3 次运行" (Chinese has no plural form)
 */
export function formatRunsCount(n: number, locale: Locale = DEFAULT_LOCALE): string {
  const template =
    n === 1
      ? t("trends_runs_count_one", locale)
      : t("trends_runs_count_other", locale);
  return template.replace("{n}", String(n));
}
