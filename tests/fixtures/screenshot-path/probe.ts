/**
 * Run by tests/screenshot-path-capture.test.ts in a child process with a
 * time limit, so a read that waits forever (a named pipe, a device) ends
 * the child instead of the test run.
 *
 * Usage: probe.ts <judge|compare> <screenshot path> <artifacts folder>
 *
 * Prints one JSON line: the call's status and error, and how many times
 * the vision model was called (it is a stub that is never expected to run).
 */
import { judge } from "../../../src/core/primitives/judge.js";
import { compare } from "../../../src/core/primitives/compare.js";

const [mode, target, workDir] = process.argv.slice(2);
if (!mode || !target || !workDir) {
  process.stderr.write("usage: probe.ts <judge|compare> <screenshot path> <artifacts folder>\n");
  process.exit(2);
}

let visionCalls = 0;
const vision = async () => {
  visionCalls++;
  return { text: "{}", inputTokens: 0, outputTokens: 0, costUsd: 0 };
};
const capture = { url_final: "https://example.com/", title: "Example", screenshot_path: target };

let out: { status: string; error?: string };
if (mode === "judge") {
  const r = await judge({ capture, cache: false, artifactsRoot: workDir, _callVision: vision });
  out = { status: r.status, error: r.error };
} else {
  const r = await compare({
    a: { capture },
    b: { capture },
    mode: "fast",
    artifactsRoot: workDir,
    _callVision: vision,
  });
  out = { status: r.status, error: r.error };
}
process.stdout.write(`${JSON.stringify({ ...out, visionCalls })}\n`);
