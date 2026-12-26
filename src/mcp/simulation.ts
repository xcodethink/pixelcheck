/**
 * The arguments that simulate the network, `mocks` and `offline`, and what a
 * reply says about them. `see` and `act` take them (src/core/mocks.ts).
 */
import { checkMocks, simulationText, type CheckedMocks, type SimulationReport } from "../core/mocks.js";
import { propertiesOf } from "../core/schema-problems.js";
import { sessionArg } from "./session-call.js";

/** The input-schema entries `see` and `act` share. */
export const SIMULATION_ARGS = {
  mocks: {
    type: "array",
    items: { type: "object" },
    description:
      'Rules that answer requests in place of the server, e.g. {"url": "**/api/orders", "status": 500}. Also method, headers, json or body or body_file, delay_ms, fail: true. The first match counts. A session keeps them until you pass others or [].',
  },
  offline: {
    type: "boolean",
    description: "true: cut the network once the page has loaded. A session stays offline until false.",
  },
} as const;

/** What the call's arguments simulate, checked. Throws for a rule that is not one. */
export function simulationArgs(args: Record<string, unknown>): { mocks?: CheckedMocks; offline?: boolean } {
  return {
    ...(args.mocks === undefined || args.mocks === null ? {} : { mocks: checkMocks(args.mocks) }),
    ...(typeof args.offline === "boolean" ? { offline: args.offline } : {}),
  };
}

/** What a call gives for `name`: itself, and in each page of a `compare`. */
export function valuesGiven(args: Record<string, unknown>, name: string): unknown[] {
  // compare takes one page in `a` and one in `b`.
  const places = [args, args.a, args.b].map((place) => (place ?? {}) as Record<string, unknown>);
  return places.map((place) => place[name]).filter((value) => value !== undefined && value !== null);
}

/**
 * Why a tool that takes neither argument is not run with one: it would
 * report on the real site what the caller takes for a simulation.
 */
export function simulationRefusal(tool: { name: string; inputSchema: unknown }, args: Record<string, unknown>): string | null {
  if ("mocks" in propertiesOf(tool.inputSchema)) return null;
  const given = Object.keys(SIMULATION_ARGS).find((name) => valuesGiven(args, name).length > 0);
  if (given === undefined) return null;
  return `${tool.name} was not run: it does not take \`${given}\`, so its result would be about the real site. see and act simulate the network.`;
}

/** The lines after the result that say what was simulated; null when nothing was. */
export function simulationNotice(result: SimulationReport, args: Record<string, unknown>): string | null {
  return simulationText(result, { inSession: sessionArg(args) !== undefined });
}
