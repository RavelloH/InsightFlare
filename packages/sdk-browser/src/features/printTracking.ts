// The print dialog opened. Browsers do not say whether anything was printed.
import { cleanIdentifier } from "@insightflare/sdk-core/privacy-identifier";
import { api } from "../kernel";
import { listen } from "./listen";
import { record } from "./record";

const FEATURE = "printTracking";
let named = -1000;

listen("beforeprint", FEATURE, (event) => {
  // The page has just reported the same dialog with a name.
  if (event.isTrusted && performance.now() - named >= 1000)
    record(FEATURE, "#print", {});
});

api.reportPrintDialog = (value) => {
  const name = typeof value == "string" ? cleanIdentifier(value) : undefined;
  if (!record(FEATURE, "#print", { name })) return false;
  named = performance.now();
  return true;
};
