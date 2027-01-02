// What became of a call, kept next to what the model reads of it, so that no
// rule has to be read out of that text again.

export interface CallOutcome {
  /** Why it failed. Absent when all of it worked. */
  code?:
    | "unknown_tool"
    | "invalid_arguments"
    | "not_run"
    | "unavailable"
    | "rejected";
  /** The same may work when it is run once more. */
  retryable: boolean;
  /** Some of it worked and left something to use. */
  partial: boolean;
  /** The commands of the cli that failed. */
  lines: { line: string; retryable: boolean }[];
}

const ONCE_MORE = /once more/i;

/** Of a message from before outcomes were kept. */
export const outcomeOfText = (content: string): CallOutcome => ({
  retryable: ONCE_MORE.test(content),
  partial: /^\[r\d+\]/m.test(content),
  lines: [...content.matchAll(/^\$ (.*)\n(Error: .*)/gm)].map(
    ([, line, text]) => ({ line: line!, retryable: ONCE_MORE.test(text!) }),
  ),
});

/** Of a call that ran in parts. */
export const joinOutcomes = (
  before: CallOutcome | undefined,
  now: CallOutcome,
): CallOutcome =>
  before
    ? {
        ...((now.code ?? before.code) && { code: now.code ?? before.code }),
        retryable: before.retryable || now.retryable,
        partial: before.partial || now.partial,
        lines: [...before.lines, ...now.lines],
      }
    : now;
