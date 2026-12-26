/**
 * Where a message tells the reader to change a setting.
 *
 * The guard's messages were written for the MCP server, whose environment
 * the MCP client sets and which has to be restarted to read it again. A run
 * (`pixelcheck run`, `explore`, `benchmark`, or `runAudit` in a program)
 * reads its own environment and the project's `.env` each time, so the same
 * messages are reworded for it.
 */

const RUN_PLACE = "in the environment or the project's .env file";

const REWORDINGS: ReadonlyArray<[RegExp, string]> = [
  [
    /,? in the PixelCheck MCP server's environment(?:, then restart the MCP client \(or the server\) so the setting takes effect| and restart (?:it|the server))?/g,
    ` ${RUN_PLACE}`,
  ],
  [/ in the server's environment/g, " in the environment"],
  [/, and restart the server\b/g, ""],
  [/\bearlier in this call\b/g, "earlier in this run"],
  [/\bpartway through a call\b/g, "partway through a run"],
  [/\bthe page the tool opened\b/g, "the page the run opened"],
];

/** `text` as a run says it. */
export function wordedForRun(text: string): string {
  return REWORDINGS.reduce((t, [from, to]) => t.replace(from, to), text);
}

/** The PIXELCHECK_ALLOW_HOSTS entry that opens `host:port` for a run: this machine's addresses need the port. */
export function howToAllowInRun(entry: string): string {
  return (
    `To allow it, write the address in the config or the scenario, or set PIXELCHECK_ALLOW_HOSTS=${entry} ${RUN_PLACE}. ` +
    "--no-guard turns the network guard off for the run."
  );
}
