import { ATTR, trackElement } from "./delegate";
import { listen } from "./listen";

listen("click", "click", (event) => {
  const element = (event.target as Element).closest?.(`[${ATTR}]`);
  if ((element?.getAttribute(ATTR + "-trigger") || "click") == "click")
    trackElement(element);
});
