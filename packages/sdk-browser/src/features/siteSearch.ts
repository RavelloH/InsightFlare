import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { api, capture, live, off, S, settle } from "../kernel";
import "./observation";

declare const cfg: RuntimeConfig;
const search = cfg.siteSearch!;
const executions = new Set<string>();
let fallback = false;
let handledByApp = false;

const permitted = () =>
  S.mode_ === "active" &&
  !off("siteSearch") &&
  !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
  (navigator as Navigator & { globalPrivacyControl?: boolean })
    .globalPrivacyControl !== true;

function emitSearch(properties: Record<string, number | string>) {
  const epoch = S.epoch_;
  const visit = S.visit_;
  return !!capture(
    {
      kind: "event",
      name: "#site_search",
      identity: visit
        ? { kind: "visit", visitId: visit.id_ }
        : { kind: "standalone" },
      properties,
    },
    visit,
    Date.now(),
    {
      context: {
        hostname: location.hostname,
        pathname: "/__insightflare_path_withheld__",
      },
      permitted: () => live(epoch) && permitted(),
    },
  );
}

api.reportSiteSearch = (result) => {
  settle();
  if (!result || !permitted()) return false;
  const { executionKey, searchKey, resultCount, method = "app" } = result;
  if (
    (method !== "app" && method !== "form") ||
    typeof executionKey !== "string" ||
    executionKey.trim() !== executionKey ||
    !/^[a-z0-9_-]{1,64}$/i.test(executionKey) ||
    executions.has(executionKey) ||
    (searchKey !== undefined && !search.searchKeys.includes(searchKey)) ||
    (method === "form" && searchKey === undefined) ||
    (resultCount !== undefined &&
      (!Number.isInteger(resultCount) ||
        resultCount < 0 ||
        resultCount > 10_000))
  )
    return false;
  // Asynchronous routers must configure the page as app-first. If a URL-only
  // page already emitted, count the first corresponding explicit fallback only
  // once; later executions have independent local execution keys.
  const matchingRoute = search.routes.find(
    (route) => route.path === location.pathname,
  );
  const suppress =
    fallback &&
    matchingRoute?.mode === "url" &&
    matchingRoute.searchKey === searchKey;
  if (suppress) {
    fallback = false;
  } else {
    const properties: Record<string, number | string> = {
      method,
      state:
        resultCount === undefined
          ? "unknown"
          : resultCount === 0
            ? "no_results"
            : "results",
    };
    if (searchKey !== undefined) properties.searchKey = searchKey;
    if (resultCount !== undefined) properties.resultCount = resultCount;
    if (
      search.terms.length &&
      typeof result.keyword === "string" &&
      result.keyword.length <= 64
    ) {
      const candidate = result.keyword.trim().toLowerCase();
      const alias = search.terms.find(
        (entry) => entry.term === candidate,
      )?.alias;
      if (alias) properties.query = alias;
    }
    if (!emitSearch(properties)) return false;
  }
  if (executions.size === 64)
    executions.delete(executions.values().next().value!);
  executions.add(executionKey);
  if (matchingRoute?.searchKey === searchKey) handledByApp = true;
  return !suppress;
};

function observeUrlSearch() {
  settle();
  if (!permitted() || fallback || handledByApp) return;
  const route = search.routes.find((entry) => entry.path === location.pathname);
  if (route?.mode !== "url") return;
  // Never read the value. The configured key is only a presence signal for a
  // results document and says nothing about result count or the input string.
  const params = new URLSearchParams(location.search);
  if (!route.queryKeys.some((key) => params.has(key))) return;
  const properties: Record<string, string> = {
    method: "url",
    state: "unknown",
  };
  if (route.searchKey) properties.searchKey = route.searchKey;
  fallback = emitSearch(properties);
}

if (search.routes.some((route) => route.mode === "url")) {
  // Bootstrap once for full navigation. SPAs explicitly report confirmations.
  // Do not replay a pending/disabled document's URL after a later re-grant.
  let initialized = false;
  S.modes_.push(() => {
    if (initialized) return;
    initialized = true;
    const epoch = S.epoch_;
    if (permitted()) {
      const path = location.pathname;
      const run = () => {
        if (live(epoch) && !handledByApp && location.pathname === path)
          observeUrlSearch();
      };
      if (document.readyState === "loading")
        document.addEventListener("DOMContentLoaded", run, { once: true });
      else queueMicrotask(run);
    }
  });
}
