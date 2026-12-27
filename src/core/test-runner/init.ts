/**
 * `pixelcheck test --init`: a Playwright configuration and one test to start
 * from. Both are ordinary Playwright files, which run without PixelCheck
 * too. Nothing that exists is changed.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { CONFIG_FILES, TEST_DIRS } from "./run.js";

const CONFIG = `import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "{testDir}",
  use: {
    // The address of your app. Tests can then open page.goto("/login").
    // baseURL: "http://localhost:3000",
    // Kept only for tests that fail.
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  // Starts your app before the tests and stops it after them.
  // webServer: {
  //   command: "npm run dev",
  //   url: "http://localhost:3000",
  //   reuseExistingServer: true,
  // },
});
`;

const EXAMPLE = `import { test, expect } from "@playwright/test";

test("a visitor can sign up", async ({ page }) => {
  // Replace this small page with your own: await page.goto("http://localhost:3000/signup");
  await page.setContent(\`
    <label>Email <input type="email"></label>
    <button onclick="document.querySelector('output').textContent = 'Welcome'">Sign up</button>
    <output></output>
  \`);

  await page.getByLabel("Email").fill("visitor@example.com");
  await page.getByRole("button", { name: "Sign up" }).click();

  await expect(page.getByRole("status")).toHaveText("Welcome");
});
`;

export interface InitResult {
  /** Files written, from the project folder. */
  created: string[];
  /** What was already there and is left as it is. */
  kept: string[];
}

function write(projectDir: string, file: string, text: string): void {
  const full = path.join(projectDir, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text, { flag: "wx" });
}

/** Write the configuration and the example test, in a project that has none. */
export function initTests(projectDir: string): InitResult {
  const result: InitResult = { created: [], kept: [] };
  const config = CONFIG_FILES.find((name) => fs.existsSync(path.join(projectDir, name)));
  if (config) {
    // It says where the tests are, so an example written elsewhere would never run.
    result.kept.push(config);
    return result;
  }
  const testDir = TEST_DIRS.find((dir) => fs.existsSync(path.join(projectDir, dir)));
  // The folder `tests` alone often holds unit tests, which Playwright cannot run.
  const dir = testDir === "e2e" ? testDir : TEST_DIRS[0];
  write(projectDir, "playwright.config.ts", CONFIG.replace("{testDir}", dir));
  result.created.push("playwright.config.ts");
  const folder = path.join(projectDir, dir);
  if (fs.existsSync(folder) && fs.readdirSync(folder).length > 0) result.kept.push(dir);
  else {
    write(projectDir, `${dir}/example.spec.ts`, EXAMPLE);
    result.created.push(`${dir}/example.spec.ts`);
  }
  return result;
}
