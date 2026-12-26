/**
 * The readable half of an export, and the template a document about the site
 * is written from.
 *
 * Titles, headings, links and errors are the page's words. They are escaped,
 * so that a page cannot add a heading, a link or an instruction that reads as
 * part of this file.
 */
import type { CoverageLevel, NotCoveredReason } from "./coverage.js";
import { COVERAGE_LEVELS } from "./coverage.js";
import type { EvidenceData, ExportedPage } from "./export.js";

/** The words of the reports for the same thing: see `before_sharing` in reporter-spa-i18n.ts. */
export const BEFORE_SHARING = "This folder holds screenshots and text from the pages, which can show personal data. Look through it before you pass it on.";

const LEVELS: Record<CoverageLevel, string> = {
  checked: "seen, and something was done on it whose result was waited for and came",
  seen: "opened, with a screenshot and a summary",
  tried: "opened, but it did not show its content, or no screenshot with a summary was taken of it",
  found: "a link leads there; it was not opened",
};

const REASONS: Record<NotCoveredReason, string> = {
  not_reached: "not opened",
  needs_sign_in: "needs a sign-in",
  blocked: "blocked",
  failed: "did not work",
  not_captured: "no evidence of its content",
};

/** Text of a page, as text. */
export function plain(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\\`*_{}[\]<>()#+|~!&-]/g, (c) => (c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === "&" ? "&amp;" : `\\${c}`));
}

/** An address or a selector, as code. */
const code = (text: string): string => `\`${text.replace(/\s+/g, " ").replace(/`/g, "%60").replace(/\|/g, "%7C")}\``;
const list = (names: readonly string[]): string => (names.length > 0 ? names.map(code).join(", ") : "none");
const row = (...cells: string[]): string => `| ${cells.join(" | ")} |`;

function pageSection(page: ExportedPage): string[] {
  const { address, level, title, also_at, found_on, steps, screenshots, headings, operated, sign_in_form, simulated, not_covered } = page;
  return [
    `### ${code(address)}`,
    "",
    `- Level: **${level}**${not_covered ? ` (${REASONS[not_covered.reason]}${not_covered.detail !== undefined ? `: ${plain(not_covered.detail)}` : ""})` : ""}`,
    ...(title !== undefined ? [`- Title: ${plain(title)}`] : []),
    ...(headings && headings.length > 0 ? [`- Headings: ${headings.map(plain).join("; ")}`] : []),
    ...(also_at ? [`- Also reached at: ${list(also_at)}`] : []),
    ...(found_on ? [`- Linked from: ${code(found_on.page)}${found_on.text !== "" ? ` as "${plain(found_on.text)}"` : ""} (${found_on.step})`] : []),
    ...(operated ?? []).map(({ step, did, confirmed_by }) => `- Done in ${step}: ${did.map(code).join(", ")}${confirmed_by !== undefined ? `; the result came: ${code(confirmed_by)}` : "; no step waited for the result"}`),
    ...(sign_in_form ? ["- It asks for a password."] : []),
    ...(simulated ? ["- Seen with made-up answers in place of the site's, or offline."] : []),
    ...(steps.length > 0 ? [`- Source: ${steps.join(", ")}`] : []),
    ...screenshots.map((file) => `- Screenshot: [${file}](${file})`),
    "",
  ];
}

/** `evidence.md`. */
export function evidenceMarkdown(data: EvidenceData): string {
  const { counts, pages, not_covered, other_sites, network_calls, actions, interruptions, left_out } = data;
  const covered = pages.filter((p) => !p.not_covered);
  const missed = Object.entries({ "calls to see and act": left_out.steps, links: left_out.links, "network calls": left_out.requests }).filter(([, n]) => n > 0);
  return [
    `# Evidence of session ${plain(data.session)}`,
    "",
    `Recorded by ${data.made_by} from ${data.first_call_at} to ${data.last_call_at}.`,
    "",
    `**${BEFORE_SHARING}**`,
    "",
    "PixelCheck worked out the level of each page from its own record of the session. The AI that used the session cannot change it. A source such as `s3` is an entry under \"What was done\".",
    "",
    row("Level", "Pages", "Meaning"),
    row("---", "---", "---"),
    ...COVERAGE_LEVELS.map((level) => row(level, String(counts[level]), LEVELS[level])),
    "",
    "## Pages",
    "",
    ...(covered.length > 0 ? covered.flatMap(pageSection) : ["No page was seen.", ""]),
    "## Not covered",
    "",
    "Nothing can be said about the content of these pages.",
    "",
    ...(not_covered.length > 0 ? pages.filter((p) => p.not_covered).flatMap(pageSection) : ["Every page that was found was seen.", ""]),
    ...(other_sites.length > 0 ? ["Links also lead to other sites, which were not looked at:", "", ...other_sites.map(({ site, links }) => `- ${code(site)} (${links})`), ""] : []),
    "## Network calls",
    "",
    "What the pages asked servers for while a call ran: names of fields, and no values. `{id}` stands for a part of a path that is a value.",
    "",
    ...(network_calls.length > 0
      ? [
          row("Method", "Address", "Status", "Query", "Sends", "Returns", "First seen", "Times"),
          row(...Array.from({ length: 8 }, () => "---")),
          ...network_calls.map((c) =>
            row(c.method, code(c.address), `${c.status ?? "no answer"}${c.mocked ? " (made up by a rule)" : ""}`, list(c.query), list(c.sends), list(c.returns), c.first_seen, String(c.times)),
          ),
        ]
      : ["None."]),
    "",
    "## What was done",
    "",
    "What was typed is left out.",
    "",
    ...interruptions.map((text) => `- ${plain(text)}`),
    ...(interruptions.length > 0 ? [""] : []),
    ...actions.flatMap(({ id, tool, at, did, status, error, page, screenshots, simulated }) => [
      `- **${id}** \`${tool}\` ${at}: ${did.length > 0 ? did.map(code).join(", ") : "looked at the open page"}${page !== undefined ? `, ending at ${code(page)}` : ""}` +
        `${status === "error" ? `. Failed: ${plain(error ?? "")}` : ""}${simulated ? ". Simulated" : ""}${screenshots.length > 0 ? `. ${screenshots.map((f) => `[${f}](${f})`).join(", ")}` : ""}`,
    ]),
    "",
    ...(missed.length > 0 ? ["## Left out", "", `The record was full. Not in this export: ${missed.map(([what, n]) => `${n} ${what}`).join(", ")}.`, ""] : []),
  ].join("\n");
}

/** `document-template.md`. */
export const DOCUMENT_TEMPLATE = `# <Title: what this document is about>

<!--
How to write this from the evidence:
- Read evidence.md and look at the screenshots first.
- Say only what the evidence shows, and name its source after each statement: (s3).
- Pages marked checked: you may say that something works, for what was done there.
- Pages marked seen: you may say what they show, not that they work.
- Pages marked tried or found: say nothing about their content. List them under "Not covered".
- What you conclude yourself, or know from elsewhere, goes under "Assumptions".
- Delete the comments when you are done, and have a person look for personal data.
-->

## Summary

<!-- Three sentences at most: what was looked at, what was found, what is open. -->

## Scope

<!-- The site, the date, signed in as what kind of user, and how many pages of each level. -->

## Pages

<!-- One part for each page that was seen or checked. -->

### <Page>

- Address:
- Level and source:
- Purpose:
- What it shows:
- What can be done there:
- What happened when it was done:

## Network calls

<!-- Those that matter to the reader. Method, address, status and field names; the values are not known. -->

## Problems found

| Problem | Page | Source |
| --- | --- | --- |

## Not covered

<!-- Copy every entry from "Not covered" in evidence.md, with its reason. Do not leave one out. -->

| Page | Level | Reason |
| --- | --- | --- |

## Assumptions

<!-- What this document says that no evidence shows. -->
`;
