/**
 * Child process for tests/delete-at-exit.test.ts: makes a folder the way a
 * unit makes its browser profile, writes a cookie file into it, prints the
 * folder's path, and waits for the test to send it a stop signal.
 *   - "alone": nothing else listens for the signal, as before a browser
 *     starts or after it closed;
 *   - "other": something else listens and decides how the process ends (it
 *     says so and exits with 0 shortly after);
 *   - "kept": the owner took the folder back before the signal;
 *   - "closing": something else listens and, as a browser does while it
 *     closes, writes to the folder again before it ends the process.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { deleteAtExit, keepAtExit } from "../../../src/core/delete-at-exit.js";

const mode = process.argv[2];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelcheck-profile-probe-"));
fs.writeFileSync(path.join(dir, "Cookies"), "session=abc");
deleteAtExit(dir);
if (mode === "kept") keepAtExit(dir);
if (mode === "other") {
  process.on("SIGTERM", () => {
    process.stdout.write("other listener ran\n");
    setTimeout(() => process.exit(0), 100);
  });
}
if (mode === "closing") {
  process.on("SIGTERM", () => {
    setTimeout(() => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "Cookies"), "session=written-while-closing");
      process.exit(0);
    }, 100);
  });
}
process.stdout.write(`${dir}\n`);
setInterval(() => undefined, 1_000);
