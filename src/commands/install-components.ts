/**
 * What `pixelcheck install <component>` can install by name. Without a name
 * the command installs what a headless audit needs: the headless shell and
 * ffmpeg.
 */
import { ensureFfmpeg, ensureHeadlessShell, installFullChromium, type HealResult } from "../core/browser-install.js";
import { installAgentComponent } from "./install-agent.js";

type Installer = (opts: { onProgress?: (line: string) => void }) => HealResult | Promise<HealResult>;

const COMPONENTS: ReadonlyMap<string, Installer> = new Map<string, Installer>([
  // One that is there but cannot be run is installed again.
  ["headless-shell", (opts) => ensureHeadlessShell({ ...opts, repair: true })],
  ["ffmpeg", (opts) => ensureFfmpeg(opts)],
  // The browser with a window, for `--headed` runs.
  ["chromium", (opts) => installFullChromium(opts)],
  // Stagehand, for natural-language steps, into PixelCheck's own folder.
  ["agent", (opts) => installAgentComponent(opts)],
]);

/** The names, in the order they are listed to the user. */
export const INSTALL_COMPONENTS: readonly string[] = [...COMPONENTS.keys()];

export interface ComponentInstall {
  ok: boolean;
  /** 0: it is there now. 1: it could not be installed. 2: there is no such component. */
  exitCode: 0 | 1 | 2;
  message: string;
}

/** Install the component called `name`, and nothing else. */
export async function installComponent(
  name: string,
  opts: { onProgress?: (line: string) => void } = {},
): Promise<ComponentInstall> {
  const install = COMPONENTS.get(name);
  if (!install) {
    return {
      ok: false,
      exitCode: 2,
      message: `There is no component ${JSON.stringify(name)}. Components: ${INSTALL_COMPONENTS.join(", ")}.`,
    };
  }
  const { status, message } = await install(opts);
  const ok = status === "installed" || status === "already-present";
  return { ok, exitCode: ok ? 0 : 1, message };
}
