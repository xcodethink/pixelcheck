/**
 * Child process for tests/delete-at-exit.test.ts: makes a folder the way a
 * unit makes its browser profile, writes a cookie file into it, and exits
 * the way a stop signal ends a run (Playwright's SIGINT handler and the MCP
 * server's SIGTERM handler call process.exit) while the folder is pending.
 * With "kept" its owner deals with it first. With "browser" an exit listener
 * added later writes into it once more, as a browser Playwright kills at exit
 * can, and the process ends the way the MCP server does, naming a second
 * folder to delete. Prints the folder's path.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { deleteAtExit, deleteLastAtExit, keepAtExit } from "../../../src/core/delete-at-exit.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelcheck-profile-probe-"));
fs.writeFileSync(path.join(dir, "Cookies"), "session=abc");
deleteAtExit(dir);
/** Not registered until the end, like the profile Playwright makes. */
const also = `${dir}-also`;
fs.mkdirSync(also);
if (process.argv[2] === "kept") keepAtExit(dir);
if (process.argv[2] !== "browser") fs.rmdirSync(also);
if (process.argv[2] === "browser") {
  process.on("exit", () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "Cookies"), "session=abc");
  });
}
process.stdout.write(`${dir}\n`);
// The unit is still running when the process is told to stop.
setTimeout(() => {
  if (process.argv[2] === "browser") deleteLastAtExit([also]);
  process.exit(130);
}, 10);
setInterval(() => undefined, 1_000);
