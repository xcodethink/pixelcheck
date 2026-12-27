/**
 * Which terminal or app a command of the step command line belongs to: when
 * that is gone, the browser it left open is closed.
 */
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";

import { isInteractiveShell, ownerIn, ownerOf, processTable, type ProcessRow } from "../src/daemon/owner.js";

/** From the outermost process to the command, which is the last. Numbers from 100. */
function under(...lines: string[]): { table: Map<number, ProcessRow>; command: number } {
  const table = new Map<number, ProcessRow>([[1, { parent: 0, args: "/sbin/launchd" }]]);
  lines.forEach((args, i) => table.set(100 + i, { parent: i === 0 ? 1 : 99 + i, args }));
  return { table, command: 99 + lines.length };
}

const owner = (...lines: string[]): string | null => {
  const { table, command } = under(...lines);
  const found = ownerIn(table, command);
  return found === null ? null : table.get(found)!.args;
};

const CLICK = "node /usr/local/bin/pixelcheck click e3";

describe("a shell that waits for commands", () => {
  it.each([
    "-zsh",
    "/bin/zsh -il",
    "bash",
    "/bin/bash --login",
    "/usr/bin/bash --init-file /opt/editor/shellIntegration-bash.sh",
    "/usr/bin/fish --init-command source /opt/editor/shellIntegration.fish",
    "pwsh -noexit -command try { . x.ps1 } catch {}",
    '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoLogo -ExecutionPolicy Bypass',
    "C:\\Windows\\System32\\cmd.exe",
    "cmd.exe /k title x",
  ])("%s", (args) => expect(isInteractiveShell(args)).toBe(true));

  it.each([
    "/bin/zsh -c pixelcheck click e3",
    "bash -lc pixelcheck click e3",
    "sh -ec true",
    "/bin/bash test.sh",
    "bash -e ./run.sh --all",
    "powershell.exe -NoProfile -Command pixelcheck see",
    "pwsh -File steps.ps1",
    'C:\\Windows\\system32\\cmd.exe /d /s /c "npx pixelcheck see"',
    "node cli.js",
    "/usr/bin/ssh host",
    "",
  ])("not: %s", (args) => expect(isInteractiveShell(args)).toBe(false));
});

describe("the owner of a command", () => {
  it("is the terminal's shell, not the assistant in it or the shell of one command", () => {
    expect(owner("/Applications/Terminal.app/Contents/MacOS/Terminal", "login -fp ana", "-zsh", "node /usr/local/bin/assistant", "/bin/zsh -c pixelcheck click e3", CLICK)).toBe("-zsh");
  });

  it("is the outer shell when a person started another in it", () => {
    expect(owner("Terminal", "-zsh", "bash", CLICK)).toBe("-zsh");
  });

  it("is the shell a script was started in, not the script", () => {
    expect(owner("Terminal", "-zsh", "bash steps.sh", CLICK)).toBe("-zsh");
  });

  it("is the editor when its assistant runs a command without a terminal", () => {
    expect(owner("/Applications/Editor.app/Contents/MacOS/Editor", "Editor Helper (Plugin)", "/bin/zsh -lc pixelcheck see", CLICK)).toBe("/Applications/Editor.app/Contents/MacOS/Editor");
  });

  it("is not what the system starts everything from", () => {
    expect(owner("/usr/lib/systemd/systemd --user", "/usr/share/editor/editor", "sh -c x", CLICK)).toBe("/usr/share/editor/editor");
    expect(owner("sshd: ana@pts/0", "-bash", CLICK)).toBe("-bash");
    expect(owner("C:\\Windows\\explorer.exe", "C:\\Editor\\Editor.exe", "cmd.exe /d /s /c x", CLICK)).toBe("C:\\Editor\\Editor.exe");
  });

  it("cannot be told of a command nothing is above, or one that has ended", () => {
    expect(owner(CLICK)).toBeNull();
    expect(ownerIn(new Map(), 7)).toBeNull();
  });

  it("ends the search where a list of processes goes in a circle", () => {
    const table = new Map([
      [5, { parent: 6, args: "a" }],
      [6, { parent: 5, args: "b" }],
    ]);
    expect(ownerIn(table, 5)).toBe(5);
  });
});

describe("this machine's processes", () => {
  it("lists this one with its parent", async () => {
    const table = await processTable();
    expect(table?.get(process.pid)?.parent).toBe(process.ppid);
  });

  it("finds an owner that is running", async () => {
    // Under a test runner that a system service started there may be none.
    const found = await ownerOf(process.pid);
    if (found) expect(() => process.kill(found.pid, 0)).not.toThrow();
  });

  it("finds none for a process that has ended", async () => {
    const child = spawn(process.execPath, ["-e", ""]);
    await new Promise((resolve) => child.on("exit", resolve));
    expect(await ownerOf(child.pid!)).toBeNull();
  });
});
