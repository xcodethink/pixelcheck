/** Fails on its first run and passes on the next: what an unstable test does. Run by tests/flaky-test-gate.test.ts. */
import { expect, test } from "@playwright/test";

test("passes only when it is run again", ({}, info) => {
  expect(info.retry).toBeGreaterThan(0);
});
