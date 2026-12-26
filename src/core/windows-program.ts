import * as path from "node:path";

/**
 * A program of Windows itself, by its full path. A bare name is looked up
 * in the current folder first, and then on a PATH where Git and other tools
 * put programs of the same name that work differently.
 */
export function windowsProgram(...parts: string[]): string {
  return path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", ...parts);
}
