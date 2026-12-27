#!/usr/bin/env node
/**
 * The program `pixelcheck`.
 *
 * `open`, `click`, `see` and the other step commands are given many times in
 * a row and only talk to the background program, so they start without the
 * rest of the command line, which takes ten times as long to load.
 */
import * as path from "node:path";
import { Command } from "commander";

import { addStepCommands, terminalIo } from "./commands/step.js";
import { loadGlobalEnvFile } from "./core/global-env.js";
import { pixelcheckHome } from "./core/home-dir.js";
import { loadProjectEnvFile } from "./core/project-env.js";

const steps = new Command("pixelcheck");
addStepCommands(steps, terminalIo());

if (steps.commands.some((command) => command.name() === process.argv[2])) {
  // As cli.ts does; it says why in this order.
  loadProjectEnvFile(path.join(process.cwd(), ".env"));
  loadGlobalEnvFile(path.join(pixelcheckHome(), ".env"));
  await steps.parseAsync();
} else {
  await import("./cli.js");
}
