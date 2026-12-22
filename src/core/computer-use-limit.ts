/**
 * The error for a computer-use task that used all its turns without the
 * model ending it. Kept apart from the computer-use loop so code that only
 * needs to recognise the error does not load the loop.
 */

/**
 * A computer-use task used all its turns without the model ending it. The
 * page may be part-way through the task (a form half filled, a click made),
 * so the step is not run again: the retry module never retries this error.
 */
export class ComputerUseLimitError extends Error {
  constructor(task: string, turns: number) {
    super(
      `Computer use did not finish within ${turns} turn${turns === 1 ? "" : "s"}: "${task}". ` +
        "The page may be part-way through the task.",
    );
    this.name = "ComputerUseLimitError";
  }
}
