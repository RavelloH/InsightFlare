import { bad, jsonResponseFor } from "@/lib/edge/admin/response";
import {
  localQuestion,
  localStore,
} from "@/lib/edge/analytics-engine/local-store";
import type { Env } from "@/lib/edge/types";
import type { LocalRuntimeResponse } from "@/lib/local-runtime";

const MAX_RANGE_MS = 366 * 86_400_000;
const STEPS = 120;

/** What the self-hosted server says about itself; only system admins ask. */
export async function handleLocalRuntime(
  req: Request,
  env: Env,
  url: URL,
  now: number,
): Promise<Response> {
  const store = localStore(env);
  const to = Number(url.searchParams.get("to") ?? now);
  const from = Number(url.searchParams.get("from") ?? to - 86_400_000);
  if (
    !store ||
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from >= to ||
    to - from > MAX_RANGE_MS
  )
    return bad(
      "Invalid invocation metrics query",
      "invalid_invocation_metrics_query",
      req,
    );
  const answer = (data: LocalRuntimeResponse) =>
    jsonResponseFor(req, { ok: true, data }, 200, {
      "cache-control": "no-store",
    });
  try {
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(10_000)]);
    const [status, series] = await Promise.all([
      store.readLocalStore("/status", { signal }),
      store.readLocalStore("/questions", {
        method: "POST",
        body: localQuestion("runtime", "series", { from, to, limit: STEPS }),
        signal,
      }),
    ]);
    if (!status.ok || !series.ok) throw new Error("local_store_failed");
    return answer({
      available: true,
      status: await status.json(),
      series: (await series.text())
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    });
  } catch {
    // Collection and everything else go on without it, and so does the page.
    return answer({ available: false, status: null, series: [] });
  }
}
