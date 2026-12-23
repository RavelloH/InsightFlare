/** Safe diagnostics for caller-supplied configuration. Never carry provider error text. */
export type AgentIssue = {
  path: (string | number)[];
  reason: string;
  /** Compiler-authored remediation only; never forward input or provider text. */
  suggestion?: string;
};
export class AgentValidationError extends Error {
  constructor(
    readonly issues: readonly AgentIssue[],
    readonly help?: { topic: string; item?: string },
  ) {
    super("invalid_input");
  }
}
