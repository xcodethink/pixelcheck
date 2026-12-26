/**
 * `list_scenarios` — enumerate scenario YAMLs in a project.
 *
 * Pure file-system read. No LLM, no browser. Reads only the folders
 * allowed-folder.ts names, and lists only files that are scenarios.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { ListScenariosResultSchema } from "../../core/result-schema.js";
import { loadScenarioFile } from "../../core/scenario.js";
import { assertFolderAllowed, othersNotice, readEach } from "../allowed-folder.js";
import { stampedTextResult, textResult, type ToolResult } from "../result.js";
import { withNotice } from "../startup.js";
import type { ToolDefinition } from "../registry.js";

const inputSchema = {
  type: "object",
  properties: {
    scenarios_dir: {
      type: "string",
      description: "Optional scenarios dir. Default: './scenarios'.",
    },
  },
};

async function handler(args: Record<string, unknown>): Promise<ToolResult> {
  if (typeof args.scenarios_dir === "string") assertFolderAllowed(args.scenarios_dir);
  const dir = typeof args.scenarios_dir === "string" ? args.scenarios_dir : "./scenarios";
  const resolved = path.resolve(dir);
  if (!fs.existsSync(resolved)) {
    return textResult(`no scenarios directory at ${resolved}`);
  }
  const { found, others } = readEach(resolved, loadScenarioFile);
  return withNotice(
    stampedTextResult("ListScenariosResult", ListScenariosResultSchema, found.map((f) => f.file)),
    othersNotice(others, "scenario"),
  );
}

export const listScenariosTool: ToolDefinition = {
  name: "list_scenarios",
  description: "List all scenarios available in the project's scenarios/ directory.",
  kind: "meta",
  resultSchema: "ListScenariosResult",
  cacheable: false,
  costEstimateUsd: { typical: 0, min: 0, max: 0, unit: "per_call" },
  sideEffects: ["fs_reads"],
  requires: { apiKeys: [], browser: false, scenariosDir: true },
  inputSchema,
  handler,
};
