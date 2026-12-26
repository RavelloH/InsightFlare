import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { visited } from "./elementsCore";
import { groupOf, nameOf } from "./elementsName";
import { textOf } from "./elementsText";
import { listen } from "./listen";
import { record } from "./record";

declare const cfg: RuntimeConfig;
const MARK = "data-insightflare-click";
const clicks = cfg.elementClick!;
const CHOSEN = ["[" + MARK + "]", ...clicks.selectors].join();
const SUBMIT = "button:not([type]),[type=submit],[type=image]";
const BUTTON =
  "button,input[type=button],input[type=submit],input[type=reset]," +
  "input[type=image],[role=button]:not([href]),[role=button][href='#']";

listen("click", "elementClick", (event) => {
  const path = visited(event);
  const element = path?.find((item) => item.matches(CHOSEN + "," + BUTTON));
  if (
    !element ||
    // The site already gives this click a name of its own.
    path!.some((item) =>
      item.matches(
        "[data-insightflare-event]:not([data-insightflare-event-trigger=submit])",
      ),
    ) ||
    (!element.matches(CHOSEN) &&
      // Counted by the link and form plugins.
      (path!.some((item) => item.matches("a[href]:not([href='#'])")) ||
        (clicks.forms &&
          element.matches(SUBMIT) &&
          (element as HTMLButtonElement).form)))
  )
    return;
  record("elementClick", "#element_click", {
    name: nameOf(element, MARK),
    type: element.matches(BUTTON)
      ? "button"
      : element.matches("a[href]")
        ? "link"
        : "other",
    text: clicks.recordText ? textOf(element) : undefined,
    group: groupOf(element),
  });
});
