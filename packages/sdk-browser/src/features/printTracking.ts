import "./observation";
import { activityPermitted, recordActivity } from "./activityObservation";
import { listen } from "./listen";
import { api, S, settle } from "../kernel";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
declare const cfg: RuntimeConfig;
const name = "printTracking";
let phase: "idle" | "open" | "closed" = "idle";
let key: string | undefined;
const cfgPrint = cfg.printTracking!;
function report(
  action: "dialog_opened" | "dialog_closed",
  method: "browser_event" | "app",
  contentKey?: string,
) {
  if (!activityPermitted(name)) return false;
  if (contentKey !== undefined && !cfgPrint.contentKeys.includes(contentKey))
    return false;
  if (action === "dialog_opened") {
    if (phase === "open") return false;
    phase = "open";
    key = contentKey;
  } else if (action === "dialog_closed") {
    if (phase === "closed") return false;
    phase = "closed";
    key = key ?? contentKey;
    if (!cfgPrint.recordClose) return false;
  } else return false;
  return recordActivity(name, "#print", {
    action,
    method,
    ...(key ? { contentKey: key } : {}),
  });
}
listen("beforeprint", name, (e) => {
  if (e.isTrusted) report("dialog_opened", "browser_event");
});
listen("afterprint", name, (e) => {
  if (e.isTrusted) report("dialog_closed", "browser_event");
});
api.reportPrintDialog = (action, contentKey) => {
  settle();
  return report(action, "app", contentKey);
};
S.modes_.push((mode) => {
  if (mode !== "active") {
    phase = "idle";
    key = undefined;
  }
});
