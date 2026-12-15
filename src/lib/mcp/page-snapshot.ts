import type { AnalyticsTimeRangeInputDto } from "@/lib/api-v1/contract/dto/analytics";
import {
  decodePageCursor,
  encodePageCursor,
  hasExactKeys,
  InvalidCursorError,
  paginationBinding,
} from "@/lib/pagination";
import type { SecretSource } from "@/lib/secrets";

type SnapshotKey = { capturedAtMs: number; cursor: string };

function snapshotKey(value: unknown): SnapshotKey | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const key = value as Record<string, unknown>;
  return hasExactKeys(key, ["capturedAtMs", "cursor"]) &&
    typeof key.capturedAtMs === "number" &&
    Number.isSafeInteger(key.capturedAtMs) &&
    typeof key.cursor === "string" &&
    key.cursor.length > 0
    ? { capturedAtMs: key.capturedAtMs, cursor: key.cursor }
    : null;
}

/** Freeze calendar presets across continuations, without bypassing provider cursor validation. */
export async function mcpPageSnapshot(
  env: SecretSource,
  timeRange: AnalyticsTimeRangeInputDto,
  now: number,
  cursor: string | null | undefined,
  identity: readonly unknown[],
) {
  const binding =
    timeRange.kind === "preset"
      ? await paginationBinding([
          "mcp-page-snapshot-v1",
          timeRange,
          ...identity,
        ])
      : null;
  const snapshot =
    binding && cursor
      ? await decodePageCursor(
          env,
          binding,
          cursor,
          "mcp-snapshot",
          snapshotKey,
        )
      : null;
  if (snapshot && (snapshot.capturedAtMs < 0 || snapshot.capturedAtMs > now))
    throw new InvalidCursorError("mcp-snapshot");
  const capturedAtMs = snapshot?.capturedAtMs ?? now;
  return {
    capturedAtMs,
    cursor: snapshot?.cursor ?? cursor ?? undefined,
    async wrapCursor(nextCursor: string | null) {
      if (!binding || !nextCursor) return nextCursor;
      return encodePageCursor(env, binding, {
        capturedAtMs,
        cursor: nextCursor,
      });
    },
  };
}

export async function wrapMcpPage<T>(
  value: T,
  snapshot: Awaited<ReturnType<typeof mcpPageSnapshot>>,
): Promise<T> {
  if (!value || typeof value !== "object") return value;
  const page = value as Record<string, unknown>;
  const pagination = page.pagination;
  if (!pagination || typeof pagination !== "object") return value;
  const meta = pagination as Record<string, unknown>;
  if (typeof meta.nextCursor !== "string") return value;
  return {
    ...page,
    pagination: {
      ...meta,
      nextCursor: await snapshot.wrapCursor(meta.nextCursor),
    },
  } as T;
}
