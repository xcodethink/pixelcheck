/**
 * `list_personas` — enumerate persona YAMLs in a project.
 *
 * Pure file-system read. No LLM, no browser. Safe to call without
 * any API keys. Reads only the folders allowed-folder.ts names, and lists
 * only files that are personas.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import { loadPersonaFile, resolveBundledPersonasDir } from "../../core/persona.js";
import { ListPersonasResultSchema } from "../../core/result-schema.js";
import { assertFolderAllowed, othersNotice, readEach } from "../allowed-folder.js";
import { stampedTextResult, type ToolResult } from "../result.js";
import { withNotice } from "../startup.js";
import type { ToolDefinition } from "../registry.js";

const inputSchema = {
  type: "object",
  properties: {
    personas_dir: {
      type: "string",
    },
  },
};

async function handler(args: Record<string, unknown>): Promise<ToolResult> {
  if (typeof args.personas_dir === "string") assertFolderAllowed(args.personas_dir);
  const dir = path.resolve(typeof args.personas_dir === "string" ? args.personas_dir : "personas");
  const own = fs.existsSync(dir) ? readEach(dir, loadPersonaFile) : { found: [], others: 0 };
  const packaged = resolveBundledPersonasDir();
  const personas = [...own.found, ...(packaged ? readEach(packaged, loadPersonaFile).found : [])].map(({ value }) => value);
  // The project's own come first, and stand in for a bundled one with the same id.
  const summary = personas.filter((p, i) => personas.findIndex(({ id }) => id === p.id) === i).map((p) => ({
    id: p.id,
    display_name: p.display_name,
    country: p.country,
    language: p.language,
    device: p.device_class,
    payment_tier: p.payment_tier,
    locale: p.locale,
    ...(p.viewport ? { viewport: p.viewport } : {}),
  }));
  return withNotice(stampedTextResult("ListPersonasResult", ListPersonasResultSchema, summary), othersNotice(own.others, "persona"));
}

export const listPersonasTool: ToolDefinition = {
  name: "list_personas",
  description:
    "The personas: id, name, country, language, device, payment tier, locale and viewport. Those in personas_dir (default ./personas) first, then the bundled ones. The ids are what `persona` takes in other tools.",
  kind: "meta",
  resultSchema: "ListPersonasResult",
  cacheable: false,
  costEstimateUsd: { typical: 0, min: 0, max: 0, unit: "per_call" },
  sideEffects: ["fs_reads"],
  requires: { apiKeys: [], browser: false },
  inputSchema,
  handler,
};
