/**
 * The message of a rule that a schema cannot express. MCP shows `expected` to
 * the caller, so the text must be fixed and never hold a received value.
 */
export const publicRule = (expected: string, message = expected) => ({
  message,
  params: { expected },
});
