/**
 * The password store of the system: the macOS keychain, the Windows
 * Credential Manager, or the Secret Service of a Linux desktop.
 *
 * PixelCheck uses the program each system has for it. Where that is
 * missing, or its store cannot be used, there is an error that says so: a
 * password is never kept anywhere else instead.
 */
import { windowsProgram } from "../windows-program.js";
import { VaultError } from "./errors.js";
import { complaintOf, findProgram, runProgram, type Ran } from "./program.js";

/** The parts of a secret. */
export type SecretField = "username" | "password";

/** One value in the store. The site is part of its name, so that a value is not found for another one. */
export interface KeychainItem {
  secret: string;
  site: string;
  field: SecretField;
}

export interface Keychain {
  /** What it is called on this system. */
  readonly name: string;
  set(item: KeychainItem, value: string, limitMs: number): Promise<void>;
  /** Undefined when it has no such item. */
  get(item: KeychainItem, limitMs: number): Promise<string | undefined>;
  /** Does nothing when it has no such item. */
  remove(item: KeychainItem, limitMs: number): Promise<void>;
}

/** The most bytes a value can have in every one of the stores. */
export const VALUE_MAX_BYTES = 1_000;

const serviceOf = ({ secret, site }: KeychainItem): string => `pixelcheck:${secret}@${site}`;

// ── macOS ──────────────────────────────────────────────────────────────

/** `find-generic-password` found nothing. */
const MAC_NOT_FOUND = 44;

/**
 * The value in what `find-generic-password -g` prints: in hexadecimal when
 * it has anything but plain characters, which `-w` does as well, without
 * saying so.
 */
export function macValue(printed: string): string | undefined {
  const line = printed.split("\n").find((l) => l.startsWith("password: "));
  const hex = line?.match(/^password: 0x([0-9A-F]+) /)?.[1];
  if (hex !== undefined) return Buffer.from(hex, "hex").toString("utf8");
  return line?.match(/^password: "(.*)"$/)?.[1];
}

/** `file` is a keychain other than the user's own. */
function macKeychain(program: string, file: string | undefined): Keychain {
  const name = file === undefined ? "the macOS keychain" : `the keychain ${file}`;
  if (file !== undefined && /["\\\p{Cc}]/u.test(file)) throw new VaultError("The path of a keychain cannot have quotes, backslashes or control characters in it.");
  const where = (item: KeychainItem): string[] => ["-a", item.field, "-s", serviceOf(item)];
  const own = file === undefined ? [] : [file];
  const run = (args: readonly string[], limitMs: number, input?: string): Promise<Ran> => runProgram("The macOS keychain", program, args, { input, limitMs });
  return {
    name,
    async set(item, value, limitMs) {
      // `-w` takes the value as an argument, which every program can read. In
      // its interactive mode `security` reads the whole command from its
      // input; hexadecimal needs no quotes.
      const quoted = [...where(item), "-l", `PixelCheck: ${item.secret}`].map((part) => `"${part}"`);
      const command = ["add-generic-password", "-U", ...quoted, "-X", Buffer.from(value, "utf8").toString("hex"), ...own.map((f) => `"${f}"`)].join(" ");
      const ran = await run(["-i"], limitMs, `${command}\n`);
      if (ran.code !== 0) throw new VaultError(`${name} did not take the value: ${complaintOf(ran)}.`);
    },
    async get(item, limitMs) {
      const ran = await run(["find-generic-password", ...where(item), "-g", ...own], limitMs);
      if (ran.code === MAC_NOT_FOUND) return undefined;
      const value = ran.code === 0 ? macValue(ran.stderr) : undefined;
      if (value === undefined) throw new VaultError(`${name} did not give the value: ${ran.code === 0 ? "its answer could not be read" : complaintOf(ran)}. It may be locked.`);
      return value;
    },
    async remove(item, limitMs) {
      const ran = await run(["delete-generic-password", ...where(item), ...own], limitMs);
      if (ran.code !== 0 && ran.code !== MAC_NOT_FOUND) throw new VaultError(`${name} did not delete the value: ${complaintOf(ran)}.`);
    },
  };
}

// ── Windows ────────────────────────────────────────────────────────────

/** No program of Windows gives a credential back, so PowerShell calls the functions that do. Texts go in and out as Base64. */
const WINDOWS_SCRIPT = `
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PixelCheckCredentials {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Credential {
    public uint Flags; public uint Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint BlobSize; public IntPtr Blob; public uint Persist; public uint AttributeCount;
    public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredWrite(ref Credential credential, uint flags);
  [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);
  [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredDelete(string target, uint type, uint flags);
  [DllImport("advapi32.dll")]
  static extern void CredFree(IntPtr buffer);
  const uint Generic = 1, LocalMachine = 2;
  public static string Set(string target, string user, byte[] value) {
    IntPtr blob = Marshal.AllocHGlobal(value.Length);
    try {
      Marshal.Copy(value, 0, blob, value.Length);
      Credential c = new Credential();
      c.Type = Generic; c.Persist = LocalMachine; c.TargetName = target; c.UserName = user;
      c.Blob = blob; c.BlobSize = (uint)value.Length;
      return CredWrite(ref c, 0) ? "ok" : "error " + Marshal.GetLastWin32Error();
    } finally { Marshal.FreeHGlobal(blob); }
  }
  public static string Get(string target) {
    IntPtr found;
    if (!CredRead(target, Generic, 0, out found)) return "error " + Marshal.GetLastWin32Error();
    try {
      Credential c = (Credential)Marshal.PtrToStructure(found, typeof(Credential));
      byte[] value = new byte[c.BlobSize];
      if (value.Length > 0) Marshal.Copy(c.Blob, value, 0, value.Length);
      return "ok " + Convert.ToBase64String(value);
    } finally { CredFree(found); }
  }
  public static string Remove(string target) {
    return CredDelete(target, Generic, 0) ? "ok" : "error " + Marshal.GetLastWin32Error();
  }
}
'@
$lines = [Console]::In.ReadToEnd().Split([char]10)
$target = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($lines[1].Trim()))
switch ($lines[0].Trim()) {
  "set" { [PixelCheckCredentials]::Set($target, $lines[2].Trim(), [Convert]::FromBase64String($lines[3].Trim())) }
  "get" { [PixelCheckCredentials]::Get($target) }
  "remove" { [PixelCheckCredentials]::Remove($target) }
}
`;

/** ERROR_NOT_FOUND. */
const WINDOWS_NOT_FOUND = "1168";

function windowsKeychain(program: string): Keychain {
  const name = "the Windows Credential Manager";
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(WINDOWS_SCRIPT, "utf16le").toString("base64")];
  /** What the function returned, or undefined when there is no such credential. */
  const call = async (action: "set" | "get" | "remove", item: KeychainItem, limitMs: number, value?: string): Promise<string | undefined> => {
    const lines = [action, Buffer.from(`${serviceOf(item)}/${item.field}`, "utf8").toString("base64"), item.field];
    // As Windows keeps the passwords that are typed into its own window.
    if (value !== undefined) lines.push(Buffer.from(value, "utf16le").toString("base64"));
    const ran = await runProgram("The Windows Credential Manager", program, args, { input: `${lines.join("\n")}\n`, limitMs });
    const [, outcome, detail = ""] = ran.stdout.match(/^(ok|error)(?: (\S*))?\s*$/m) ?? [];
    if (outcome === "ok") return detail;
    if (outcome === "error" && detail === WINDOWS_NOT_FOUND) return undefined;
    throw new VaultError(`${name} could not be used: ${outcome === "error" ? `Windows error ${detail}` : complaintOf(ran)}.`);
  };
  return {
    name,
    async set(item, value, limitMs) {
      await call("set", item, limitMs, value);
    },
    async get(item, limitMs) {
      const value = await call("get", item, limitMs);
      return value === undefined ? undefined : Buffer.from(value, "base64").toString("utf16le");
    },
    async remove(item, limitMs) {
      await call("remove", item, limitMs);
    },
  };
}

// ── Linux ──────────────────────────────────────────────────────────────

function linuxKeychain(): Keychain {
  const name = "the Secret Service";
  const run = async (args: readonly string[], limitMs: number, input?: string): Promise<Ran> => {
    const program = findProgram("secret-tool");
    if (program === undefined) {
      throw new VaultError(
        "The program secret-tool, which reaches the password store of a Linux desktop, is not installed. " +
          "It is in the package libsecret-tools (Debian, Ubuntu) or libsecret (Fedora, Arch). A login in 1Password needs no such store: see --op of pixelcheck secret add.",
      );
    }
    return runProgram("The Secret Service", program, args, { input, limitMs });
  };
  const where = ({ secret, site, field }: KeychainItem): string[] => ["service", "pixelcheck", "secret", secret, "site", site, "field", field];
  const failed = (what: string, ran: Ran): VaultError =>
    new VaultError(`${name} did not ${what}: ${complaintOf(ran)}. It needs a desktop with a running password store, such as GNOME Keyring or KWallet.`);
  return {
    name,
    async set(item, value, limitMs) {
      const ran = await run(["store", `--label=PixelCheck: ${item.secret} (${item.field})`, ...where(item)], limitMs, value);
      if (ran.code !== 0) throw failed("take the value", ran);
    },
    async get(item, limitMs) {
      const ran = await run(["lookup", ...where(item)], limitMs);
      if (ran.code === 0) return ran.stdout;
      // It says nothing when there is no such item.
      if (ran.stderr.trim() === "") return undefined;
      throw failed("give the value", ran);
    },
    async remove(item, limitMs) {
      const ran = await run(["clear", ...where(item)], limitMs);
      if (ran.code !== 0 && ran.stderr.trim() !== "") throw failed("delete the value", ran);
    },
  };
}

export interface KeychainChoice {
  /** macOS only: a keychain other than the user's own, by its path. */
  file?: string;
  platform?: NodeJS.Platform;
  /** The program of macOS or Windows, in place of the system's: for tests. */
  program?: string;
}

/** The password store of this system. Throws a {@link VaultError} when PixelCheck knows none. */
export function systemKeychain({ file, platform = process.platform, program }: KeychainChoice = {}): Keychain {
  if (file !== undefined && platform !== "darwin") throw new VaultError("Only macOS has keychains in files.");
  if (platform === "darwin") return macKeychain(program ?? "/usr/bin/security", file);
  if (platform === "win32") return windowsKeychain(program ?? windowsProgram("WindowsPowerShell", "v1.0", "powershell.exe"));
  if (platform === "linux") return linuxKeychain();
  throw new VaultError(`PixelCheck does not know the password store of this system (${platform}).`);
}
