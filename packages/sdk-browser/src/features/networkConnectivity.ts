// Interruptions of the connection, sent once it is back. Nothing can be sent
// before, and a page closed without a connection leaves no record.
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { S } from "../kernel";
import { listen } from "./listen";
import { record } from "./record";

declare const cfg: RuntimeConfig;
const FEATURE = "networkConnectivity";
/** A connection that fails again within this time was not back yet. */
const STABLE_MS = 1000;
let lost: number | undefined = navigator.onLine ? undefined : Date.now();
let waiting: ReturnType<typeof setTimeout>;

listen("offline", FEATURE, (event) => {
  if (!event.isTrusted) return;
  clearTimeout(waiting);
  // Date also counts while the device sleeps.
  lost ??= Date.now();
});

listen("online", FEATURE, (event) => {
  if (!event.isTrusted || lost == null) return;
  clearTimeout(waiting);
  const offlineMs = Math.min(86400000, Math.max(0, Date.now() - lost));
  waiting = setTimeout(() => {
    lost = undefined;
    if (offlineMs < cfg.networkConnectivity!.minOfflineMs) return;
    const { connection } = navigator as Navigator & {
      connection?: { effectiveType?: string };
    };
    const type = connection?.effectiveType;
    record(FEATURE, "#network_change", {
      offlineMs,
      effectiveType: /^(?:slow-2g|[234]g)$/.test(type ?? "") ? type : undefined,
    });
  }, STABLE_MS);
});

S.modes_.push((mode) => {
  if (mode == "active") return;
  clearTimeout(waiting);
  lost = undefined;
});
