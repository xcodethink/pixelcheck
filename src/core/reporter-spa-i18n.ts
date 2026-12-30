/**
 * Localised UI strings for the audit-explorer.html SPA (closes
 * partial). The dictionary is exported so the SPA renderer can
 * inline it as JSON; the runtime locale switch happens in the browser
 * via `URLSearchParams("?lang=...")` with `navigator.language` as
 * fallback.
 *
 * Why a separate module from src/core/i18n.ts:
 *
 * The 90-key static-reporter dictionary (`i18n.ts`) is for the audit.html
 * + audit.pdf + reporter-trends.html + reporter-diff.* outputs — those
 * render server-side at one fixed locale per call. The SPA is different:
 * it ships all 5 locales inline and switches at runtime, so the
 * dictionary it embeds must be a strict subset that fits in the HTML
 * payload (~3 KB / locale × 5 = ~15 KB inline overhead, fine).
 *
 * Keep keys sorted alphabetically. Use `{n}` and `{total}` placeholders
 * for interpolated count strings — the SPA does a tiny `.replace(/\{n\}/g, ...)`
 * substitution.
 *
 * As in i18n.ts, the translations were written and reviewed by AI models;
 * no native speaker has reviewed them yet.
 */

export const SPA_LOCALES = ["en", "zh-CN", "ja", "es", "de"] as const;
export type SpaLocale = (typeof SPA_LOCALES)[number];
export const SPA_DEFAULT_LOCALE: SpaLocale = "en";

const en = {
  audit_explorer_title: "Audit Explorer",
  before_sharing:
    "This report holds screenshots and text from the pages, which can show personal data. Look through it before you pass it on.",
  btn_collapse: "Collapse",
  btn_expand_all: "Expand all",
  count_format: "{n} of {total}",
  criterion_met: "Met",
  criterion_missed: "Not met",
  empty_no_results: "No results match your filters.",
  filter_all: "all",
  filter_any: "any",
  filter_dim_max: "dim ≤",
  filter_issue: "issue",
  filter_persona: "persona",
  filter_scenario: "scenario",
  filter_status: "status",
  judged_by_caller: "Judged by the AI that called PixelCheck; no model key was used.",
  not_scored: "Not scored",
  section_criteria: "Success criteria",
  section_dimensions: "Dimensions",
  section_goal: "Goal",
  section_issues_n: "Issues ({n})",
  section_steps_n: "Steps ({n})",
  step_col_duration: "duration",
  step_col_id: "id",
  step_col_status: "status",
  step_col_timing: "timing",
  step_col_type: "type",
  step_col_via: "via",
  step_picture: "Step {id}",
  summary_cost: "Cost",
  summary_fail: "Fail",
  summary_issues: "Issues",
  summary_pass: "Pass",
  summary_total: "Total",
  summary_warn: "Warn",
};

const zhCN: Record<keyof typeof en, string> = {
  audit_explorer_title: "审计报告查看器",
  before_sharing: "报告里有页面的截图和文字，可能含个人信息。发给别人之前先看一遍。",
  btn_collapse: "全部折叠",
  btn_expand_all: "全部展开",
  count_format: "{n} / {total}",
  criterion_met: "达到",
  criterion_missed: "未达到",
  empty_no_results: "没有匹配筛选条件的结果。",
  filter_all: "全部",
  filter_any: "不限",
  filter_dim_max: "维度 ≤",
  filter_issue: "问题",
  filter_persona: "模拟用户",
  filter_scenario: "场景",
  filter_status: "状态",
  judged_by_caller: "由调用 PixelCheck 的 AI 判断，没有使用模型 key。",
  not_scored: "未评分",
  section_criteria: "成功标准",
  section_dimensions: "各维度评分",
  section_goal: "目标",
  section_issues_n: "问题 ({n})",
  section_steps_n: "步骤 ({n})",
  step_col_duration: "耗时",
  step_col_id: "编号",
  step_col_status: "状态",
  step_col_timing: "用时对比",
  step_col_type: "类型",
  step_col_via: "执行方式",
  step_picture: "步骤 {id}",
  summary_cost: "花费",
  summary_fail: "失败",
  summary_issues: "问题数",
  summary_pass: "通过",
  summary_total: "总计",
  summary_warn: "有问题",
};

const ja: Record<keyof typeof en, string> = {
  audit_explorer_title: "監査エクスプローラー",
  before_sharing: "このレポートにはページのスクリーンショットとテキストが含まれ、個人情報が写っている場合があります。共有する前に確認してください。",
  btn_collapse: "すべて折りたたむ",
  btn_expand_all: "すべて展開",
  count_format: "{n} / {total}",
  criterion_met: "達成",
  criterion_missed: "未達成",
  empty_no_results: "条件に一致する結果はありません。",
  filter_all: "すべて",
  filter_any: "指定なし",
  filter_dim_max: "評価項目 ≤",
  filter_issue: "問題",
  filter_persona: "ペルソナ",
  filter_scenario: "シナリオ",
  filter_status: "ステータス",
  judged_by_caller: "PixelCheck を呼び出した AI が判定しました。モデルのキーは使用していません。",
  not_scored: "未評価",
  section_criteria: "成功基準",
  section_dimensions: "評価項目",
  section_goal: "目標",
  section_issues_n: "問題 ({n})",
  section_steps_n: "ステップ ({n})",
  step_col_duration: "所要時間",
  step_col_id: "ID",
  step_col_status: "ステータス",
  step_col_timing: "時間の比較",
  step_col_type: "種別",
  step_col_via: "実行方法",
  step_picture: "ステップ {id}",
  summary_cost: "コスト",
  summary_fail: "不合格",
  summary_issues: "問題数",
  summary_pass: "合格",
  summary_total: "合計",
  summary_warn: "問題あり",
};

const es: Record<keyof typeof en, string> = {
  audit_explorer_title: "Explorador de auditoría",
  before_sharing:
    "Este informe contiene capturas y textos de las páginas, que pueden mostrar datos personales. Revíselo antes de compartirlo.",
  btn_collapse: "Contraer todo",
  btn_expand_all: "Expandir todo",
  count_format: "{n} de {total}",
  criterion_met: "Cumplido",
  criterion_missed: "No cumplido",
  empty_no_results: "Ningún resultado coincide con los filtros.",
  filter_all: "todos",
  filter_any: "cualquiera",
  filter_dim_max: "dim ≤",
  filter_issue: "incidencia",
  filter_persona: "perfil",
  filter_scenario: "escenario",
  filter_status: "estado",
  judged_by_caller: "Evaluado por la IA que llamó a PixelCheck; no se usó ninguna clave de modelo.",
  not_scored: "Sin puntuación",
  section_criteria: "Criterios de éxito",
  section_dimensions: "Dimensiones",
  section_goal: "Objetivo",
  section_issues_n: "Incidencias ({n})",
  section_steps_n: "Pasos ({n})",
  step_col_duration: "duración",
  step_col_id: "id",
  step_col_status: "estado",
  step_col_timing: "comparación de tiempos",
  step_col_type: "tipo",
  step_col_via: "método",
  step_picture: "Paso {id}",
  summary_cost: "Coste",
  summary_fail: "No aprobado",
  summary_issues: "Incidencias",
  summary_pass: "Aprobado",
  summary_total: "Total",
  summary_warn: "Con incidencias",
};

const de: Record<keyof typeof en, string> = {
  audit_explorer_title: "Audit-Explorer",
  before_sharing:
    "Dieser Bericht enthält Screenshots und Texte der Seiten, die personenbezogene Daten zeigen können. Sehen Sie ihn durch, bevor Sie ihn weitergeben.",
  btn_collapse: "Alle einklappen",
  btn_expand_all: "Alle ausklappen",
  count_format: "{n} von {total}",
  criterion_met: "Erfüllt",
  criterion_missed: "Nicht erfüllt",
  empty_no_results: "Keine Ergebnisse entsprechen den Filtern.",
  filter_all: "alle",
  filter_any: "beliebig",
  filter_dim_max: "Dim. ≤",
  filter_issue: "Problem",
  filter_persona: "Persona",
  filter_scenario: "Szenario",
  filter_status: "Status",
  judged_by_caller: "Beurteilt von der KI, die PixelCheck aufgerufen hat; es wurde kein Modellschlüssel verwendet.",
  not_scored: "Nicht bewertet",
  section_criteria: "Erfolgskriterien",
  section_dimensions: "Dimensionen",
  section_goal: "Ziel",
  section_issues_n: "Probleme ({n})",
  section_steps_n: "Schritte ({n})",
  step_col_duration: "Dauer",
  step_col_id: "ID",
  step_col_status: "Status",
  step_col_timing: "Zeitvergleich",
  step_col_type: "Typ",
  step_col_via: "Methode",
  step_picture: "Schritt {id}",
  summary_cost: "Kosten",
  summary_fail: "Nicht bestanden",
  summary_issues: "Probleme",
  summary_pass: "Bestanden",
  summary_total: "Gesamt",
  summary_warn: "Mit Problemen",
};

export const SPA_I18N: Record<SpaLocale, Record<keyof typeof en, string>> = {
  en,
  "zh-CN": zhCN,
  ja,
  es,
  de,
};

export type SpaTranslationKey = keyof typeof en;

export function spaTranslationKeys(): readonly SpaTranslationKey[] {
  return Object.keys(en) as SpaTranslationKey[];
}

/**
 * Family-aware locale matcher that mirrors the SPA's runtime logic. Useful
 * for the unit tests so the JS in reporter-spa.ts and the TypeScript here
 * stay in sync.
 */
export function normaliseSpaLocale(raw: string | undefined): SpaLocale {
  if (!raw) return SPA_DEFAULT_LOCALE;
  const trimmed = raw.trim();
  if (!trimmed) return SPA_DEFAULT_LOCALE;
  if ((SPA_LOCALES as readonly string[]).includes(trimmed)) {
    return trimmed as SpaLocale;
  }
  const lower = trimmed.toLowerCase();
  for (const supported of SPA_LOCALES) {
    if (supported.toLowerCase() === lower) return supported;
  }
  if (lower.startsWith("zh")) return "zh-CN";
  if (lower.startsWith("ja")) return "ja";
  if (lower.startsWith("es")) return "es";
  if (lower.startsWith("de")) return "de";
  if (lower.startsWith("en")) return "en";
  return SPA_DEFAULT_LOCALE;
}

/** Substitute `{key}` placeholders with values; missing keys leave the placeholder verbatim. */
export function spaInterpolate(
  template: string,
  vars: Record<string, string | number>,
): string {
  return template.replace(/\{(\w+)\}/g, (_m, k) =>
    k in vars ? String(vars[k]) : `{${k}}`,
  );
}

/** Look up a translated string with fallback to en if locale or key is unknown. */
export function spaT(
  locale: SpaLocale,
  key: SpaTranslationKey,
  vars?: Record<string, string | number>,
): string {
  const dict = SPA_I18N[locale] ?? SPA_I18N[SPA_DEFAULT_LOCALE];
  const tpl = dict[key] ?? SPA_I18N[SPA_DEFAULT_LOCALE][key];
  return vars ? spaInterpolate(tpl, vars) : tpl;
}

/** Returns the keys missing from a given locale's dictionary. Always [] today; future-proofing. */
export function lintSpaTranslations(locale: SpaLocale): SpaTranslationKey[] {
  const enKeys = Object.keys(en) as SpaTranslationKey[];
  const dict = SPA_I18N[locale] ?? {};
  return enKeys.filter((k) => !(k in dict));
}
