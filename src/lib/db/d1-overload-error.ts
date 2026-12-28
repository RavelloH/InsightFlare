export function isD1Overload(error: unknown): boolean {
  for (let depth = 0; error instanceof Error && depth < 4; depth += 1) {
    if (/\bD1 DB is overloaded\b/i.test(error.message)) return true;
    error = error.cause;
  }
  return false;
}
