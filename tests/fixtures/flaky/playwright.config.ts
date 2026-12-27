/** The repository's own Playwright settings, pointed at the one test in this folder. */
import { defineConfig } from "@playwright/test";
import base from "../../../playwright.config.js";

export default defineConfig(base, {
  testDir: ".",
  testMatch: "passes-on-retry.ts",
  outputDir: process.env.FLAKY_FIXTURE_OUT,
});
