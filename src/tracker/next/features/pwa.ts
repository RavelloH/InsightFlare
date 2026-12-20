import "./observation";
import { listen } from "./listen";
import { api, capture, live, off, S, settle } from "../kernel";
const permit = () =>
  S.mode_ === "active" &&
  !off("pwa") &&
  !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
  (navigator as Navigator & { globalPrivacyControl?: boolean })
    .globalPrivacyControl !== true;
function send(name: string, properties: Record<string, string>) {
  const epoch = S.epoch_;
  return (
    permit() &&
    !!capture(
      { kind: "event", name, identity: { kind: "standalone" }, properties },
      null,
      Date.now(),
      {
        context: {
          hostname: location.hostname,
          pathname: "/__insightflare_path_withheld__",
        },
        permitted: () => live(epoch) && permit(),
      },
    )
  );
}
let prompts = new WeakMap<object, boolean>();
let installed = false,
  checkedLaunch = false;
api.reportPwaPrompt = (prompt, outcome) => {
  settle();
  if (!permit() || !prompt || typeof prompt !== "object") return false;
  if (outcome === "shown") {
    if (prompts.has(prompt)) return false;
    prompts.set(prompt, false);
  } else {
    if (
      (outcome !== "accepted" && outcome !== "dismissed") ||
      prompts.get(prompt) !== false
    )
      return false;
    prompts.set(prompt, true);
  }
  return send("#pwa_install_prompt", { source: "app", outcome });
};
function install(source: string) {
  if (installed || !permit()) return false;
  installed = true;
  return send("#pwa_install", { source });
}
api.reportPwaInstalled = (evidence) => {
  settle();
  return !!evidence && typeof evidence === "object" && install("app_confirmed");
};
listen("appinstalled", "pwa", (e) => {
  if (e.isTrusted) install("browser_event");
});
S.modes_.push(() => {
  if (!permit()) {
    prompts = new WeakMap();
    checkedLaunch = true;
    return;
  }
  if (checkedLaunch) return;
  checkedLaunch = true;
  for (const mode of ["standalone", "minimal-ui", "fullscreen"]) {
    if (
      (mode !== "fullscreen" ||
        (navigator as Navigator & { standalone?: boolean }).standalone ===
          true) &&
      !document.fullscreenElement &&
      window.matchMedia?.("(display-mode: " + mode + ")").matches
    ) {
      send("#pwa_launch", {
        displayMode: mode.replace("-", "_"),
        detection: "media_query",
      });
      return;
    }
  }
  if ((navigator as Navigator & { standalone?: boolean }).standalone === true)
    send("#pwa_launch", { displayMode: "standalone", detection: "platform" });
});
