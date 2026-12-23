/**
 * Child process for tests/delete-at-exit.test.ts: makes a folder the way a
 * unit makes its browser profile, writes a cookie file into it, and exits
 * the way a stop signal ends a run (Playwright's SIGINT handler and the MCP
 * server's SIGTERM handler call process.exit) while the folder is pending.
 * With "kept" its owner deals with it first. Prints the folder's path.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { deleteAtExit, keepAtExit } from "../../../src/core/delete-at-exit.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelcheck-profile-probe-"));
fs.writeFileSync(path.join(dir, "Cookies"), "session=abc");
deleteAtExit(dir);
if (process.argv[2] === "kept") keepAtExit(dir);
process.stdout.write(`${dir}\n`);
// The unit is still running when the process is told to stop.
setTimeout(() => process.exit(130), 10);
setInterval(() => undefined, 1_000);
