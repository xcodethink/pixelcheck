/** The `browser` argument in a call to a tool that works only in Chromium. */
import { propertiesOf } from "../core/schema-problems.js";
import { valuesGiven } from "./simulation.js";

/**
 * Why a tool that does not take `browser` is not run with one other than
 * Chromium: it would report on Chromium what the caller takes for a finding
 * about the browser it named.
 */
export function browserRefusal(tool: { name: string; inputSchema: unknown }, args: Record<string, unknown>): string | null {
  if ("browser" in propertiesOf(tool.inputSchema)) return null;
  if (valuesGiven(args, "browser").every((name) => name === "chromium")) return null;
  return `${tool.name} was not run: it does not take \`browser\`, so its result would be about Chromium. see and act open pages in other browsers.`;
}
