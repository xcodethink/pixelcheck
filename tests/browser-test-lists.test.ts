/**
 * The browser tests are named twice: vitest.integration.config.ts runs them,
 * and vitest.config.ts leaves them out of the matrix, whose machines have no
 * browser. A file named only in the first is run by both, and that passes on
 * a developer's machine. One named only in the second is run by neither.
 */
import { describe, expect, it } from "vitest";

import browserConfig from "../vitest.integration.config.js";
import unitConfig from "../vitest.config.js";

const browserTests = (list: readonly string[] | undefined): string[] =>
  (list ?? []).filter((f) => /^tests\/integration\/.*\.test\.ts$/.test(f)).sort();

describe("the lists of browser tests", () => {
  it("name the same files", () => {
    const run = browserTests(browserConfig.test?.include);
    expect(run.length).toBeGreaterThan(50);
    expect(browserTests(unitConfig.test?.exclude)).toEqual(run);
  });
});
