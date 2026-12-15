import { sha256Hex } from "@/lib/sha256";

/** Preserve the existing ordered resource projections and wire tokens. */
export function contentVersion(projection: unknown): Promise<string> {
  return sha256Hex(JSON.stringify(projection));
}

export function revisionVersion(revision: number): string {
  return String(revision);
}

export function assertExpectedVersion(
  expected: string | undefined,
  current: string | null,
): void {
  if (expected !== current) throw Error("conflict");
}

export function assertSingleMutation(changes: number): void {
  if (changes !== 1) throw Error("conflict");
}
