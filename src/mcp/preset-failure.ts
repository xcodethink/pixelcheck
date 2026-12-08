/**
 * Execution-failure fields for the two preset tools (`audit_url`,
 * `explore_url`), which run the full audit pipeline.
 *
 * Their `status` is the audit verdict: `fail` when the page has serious
 * problems. Whether the run itself completed is reported separately, in
 * `execution_failed` and `error`, so a caller can tell "the page failed"
 * from "the tool failed". The URL goes into `error` because neither
 * envelope has a URL field and the reason should say what was being run.
 */

import type { AuditRun } from "../core/types.js";
import type { UnitExecutionFailure } from "../core/runner.js";
import { firstErrorLine } from "./result.js";

export interface PresetFailureFields {
  execution_failed: boolean;
  error?: string;
  screenshot_path?: string;
}

export function presetFailureFields(args: {
  /** "audit" or "exploration", used in the reason sentence. */
  label: string;
  url: string;
  audit: AuditRun;
  executionFailures: UnitExecutionFailure[] | undefined;
}): PresetFailureFields {
  const failure = args.executionFailures?.[0];
  if (failure) {
    return {
      execution_failed: true,
      error: `The ${args.label} of ${args.url} did not complete: ${firstErrorLine(failure.error)}`,
      ...(failure.screenshot_path ? { screenshot_path: failure.screenshot_path } : {}),
    };
  }
  if (args.audit.results.length === 0) {
    return {
      execution_failed: true,
      error: `The ${args.label} of ${args.url} did not run: no result was produced.`,
    };
  }
  return { execution_failed: false };
}
