/** Safe diagnostics for caller-supplied configuration. Never carry provider error text. */
export type AgentIssue = {
  path: (string | number)[];
  reason: string;
  /** Compiler-authored remediation only; never forward input or provider text. */
  suggestion?: string;
  /** What the public contract takes at this path. */
  expected?: string;
  /** Position in a DSL expression, counted like a JavaScript string index. */
  offset?: number;
};
export class AgentValidationError extends Error {
  constructor(
    readonly issues: readonly AgentIssue[],
    readonly help?: { topic: string; item?: string },
  ) {
    super("invalid_input");
  }
}
