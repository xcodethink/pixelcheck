/**
 * Loads the natural-language component while the test file is loaded.
 *
 * `runDoctor`, and `findAgentComponent` without a lookup, load it to see
 * whether it works. That is some 850 files. Whichever test did it first had
 * to do it within its own 5 seconds, and on a slow machine it could not.
 * Loading a test file has no such limit, and a module is loaded only once.
 *
 * tests/agent-component-loaded.test.ts fails for a file that runs doctor
 * without this import.
 */

// One CI job runs without the component. What the tests say about that is
// theirs to check.
await import("@browserbasehq/stagehand").catch(() => undefined);

export {};
