import { allowed, api, off, S, settle, type Visit } from "../kernel";
import { listen } from "./listen";
import { record } from "./record";

const FEATURE = "pwa";
type Navigator = typeof navigator & { standalone?: boolean };

const prompts = new WeakMap<object, "open" | "closed">();
let installed = false;
let launched = false;

api.reportPwaPrompt = (prompt, outcome) => {
  settle();
  if (!prompt || typeof prompt !== "object" || !allowed()) return false;
  const shown = outcome === "shown";
  if (
    (!shown && outcome !== "accepted" && outcome !== "dismissed") ||
    prompts.get(prompt) !== (shown ? undefined : "open")
  )
    return false;
  prompts.set(prompt, shown ? "open" : "closed");
  return record(FEATURE, "#pwa_install_prompt", { source: "app", outcome });
};

const install = (source: string) =>
  !installed && (installed = record(FEATURE, "#pwa_install", { source }));

api.reportPwaInstalled = (evidence) =>
  !!evidence && typeof evidence === "object" && install("app_confirmed");
listen("appinstalled", FEATURE, (event) => {
  if (event.isTrusted) install("browser_event");
});

const launch = (visit?: Visit | null) => {
  if (launched || !allowed()) return;
  const { standalone } = navigator as Navigator;
  const mode = ["standalone", "minimal-ui", "fullscreen"].find(
    (item) =>
      // A page can also be shown in full by the visitor.
      (item != "fullscreen" || standalone) &&
      !document.fullscreenElement &&
      window.matchMedia?.(`(display-mode: ${item})`).matches,
  );
  if (mode || standalone)
    launched = record(
      FEATURE,
      "#pwa_launch",
      {
        displayMode: mode?.replace("-", "_") ?? "standalone",
        detection: mode ? "media_query" : "platform",
      },
      visit,
    );
  else launched = true;
};

const nextVisit = S.onVisit_;
S.onVisit_ = (visit) => {
  nextVisit?.(visit);
  launch(visit);
};

S.modes_.push(() => {
  if (!S.visit_ && S.auto_ && !S.hadVisit_ && !off("pageview")) return;
  launch(S.visit_);
});
