import { ATTR, trackElement } from "./delegate";
import { listen } from "./listen";

// Declared forms only; form values are never read.
listen("submit", "form", (event) =>
  trackElement(
    (event.target as Element).closest?.(`[${ATTR}][${ATTR}-trigger=submit]`),
  ),
);
