// One listener for everything that starts with a click on a link. A click is
// counted once, by the first plugin that recognizes it; only a link to another
// site is counted as that as well.
import { off, settle } from "../kernel";
import { visited } from "./elementsCore";
import { listen } from "./listen";

export interface LinkClick {
  /** Everything that was clicked, innermost first. */
  path_: Element[];
  link_?: HTMLAnchorElement;
  /** Where the link leads, resolved like the browser does. */
  url_?: URL;
  event_: MouseEvent;
}

/** The order in which plugins are asked. */
export const enum LinkPlace {
  outbound,
  fileDownloads,
  contactLinks,
  shareTracking,
  anchorNavigation,
  internalLinks,
}

/** True if the click is this plugin's, whether or not it was recorded. */
type LinkHandler = (click: LinkClick) => boolean | void;

/** By place in LinkPlace; plugins that are not installed leave holes. */
const handlers: LinkHandler[] = [];

export const onLink = (
  place: LinkPlace,
  feature: string,
  handler: LinkHandler,
) => {
  handlers[place] = (click) => !off(feature) && handler(click);
};

for (const type of ["click", "auxclick"])
  listen(type, "links", (event) => {
    const click = event as MouseEvent;
    // The secondary button only opens a menu.
    if (click.button != (type == "click" ? 0 : 1)) return;
    const path = visited(event);
    if (!path) return;
    settle();
    const link = path.find((element) => element.matches("a[href],area[href]"));
    let url: URL | undefined;
    try {
      url = link && new URL(link.getAttribute("href")!, document.baseURI);
    } catch {
      // Leads nowhere.
    }
    handlers.some((handler) =>
      handler({
        path_: path,
        link_: link as HTMLAnchorElement,
        url_: url,
        event_: click,
      }),
    );
  });
