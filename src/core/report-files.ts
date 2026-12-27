import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Write a report of work that is finished and paid for. When that fails, for
 * example on a full disk, the half of it that was written is removed, and
 * the return value says what is missing, for the caller to pass on with the
 * result: the result must not be lost with the file.
 */
export function reportNotWritten(file: string, write: () => void): string | undefined {
  try {
    write();
    return undefined;
  } catch (err) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // It stays; what is said about it is true either way.
    }
    return `${path.basename(file)} could not be written: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** Write the reports `files` (text by file name) to `dir`. Returns what is missing, one line for each. */
export function writeReports(dir: string, files: Record<string, string>): string[] {
  return Object.entries(files).flatMap(([name, text]) => {
    const file = path.join(dir, name);
    return reportNotWritten(file, () => fs.writeFileSync(file, text, "utf8")) ?? [];
  });
}
