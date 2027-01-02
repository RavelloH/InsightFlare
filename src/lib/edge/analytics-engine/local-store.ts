import type { Env } from "@/lib/edge/types";

import { isAnalyticsEngineDisabled } from "./config";

/**
 * The self-hosted build has no Analytics Engine. Its runtime puts an object of
 * its own in place of the bindings (docker/runtime/observability-binding.mjs),
 * which also answers what the SQL API would: questions with a name and
 * parameters, never SQL. The answers have the same columns.
 *
 * The build for Cloudflare drops everything behind VITE_LOCAL_OBSERVABILITY.
 */
interface LocalStore {
  readLocalStore(path: string, init?: RequestInit): Promise<Response>;
}

export function localStore(env: Env): LocalStore | null {
  if (import.meta.env.VITE_LOCAL_OBSERVABILITY !== "1") return null;
  if (isAnalyticsEngineDisabled(env)) return null;
  const binding = env.INVOCATION_METRICS as unknown as
    Partial<LocalStore> | undefined;
  return typeof binding?.readLocalStore === "function"
    ? (binding as LocalStore)
    : null;
}

/** Takes the place of the request to the SQL API; its body is a question. */
export function localStoreFetch(env: Env): typeof fetch | undefined {
  if (import.meta.env.VITE_LOCAL_OBSERVABILITY !== "1") return undefined;
  const store = localStore(env);
  return store
    ? (_url, init) =>
        store.readLocalStore("/questions", {
          method: "POST",
          body: init?.body,
          signal: init?.signal,
        })
    : undefined;
}

export function localQuestion(
  dataset: "requests" | "invocations" | "runtime",
  name: string,
  input: unknown,
): string {
  return JSON.stringify({ dataset, name, input });
}
