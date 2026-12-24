// One listener for everything that starts with a click on a link. A click is
// counted once, by the first plugin that recognizes it; only a link to another
// site is counted as that as well.
import { off, S, settle, type TargetType } from "../kernel";
import { visited } from "./elements";
import { listen } from "./listen";

export interface LinkClick {
  /** Everything that was clicked, innermost first. */
  path_: Element[];
  link_?: HTMLAnchorElement;
  /** Where the link leads, resolved like the browser does. */
  url_?: URL;
  event_: MouseEvent;
}

/** In the order they are asked. */
const ORDER = [
  "outbound",
  "fileDownloads",
  "contactLinks",
  "shareTracking",
  "anchorNavigation",
  "internalLinks",
] as const;
type LinkPlugin = (typeof ORDER)[number];

/** True if the click is this plugin's, whether or not it was recorded. */
type LinkHandler = (click: LinkClick) => boolean | void;

const handlers: Partial<Record<LinkPlugin, LinkHandler>> = {};

export const onLink = (feature: LinkPlugin, handler: LinkHandler) => {
  handlers[feature] = handler;
};

export const isWeb = (url?: URL): url is URL =>
  !!url && /^https?:$/.test(url.protocol);

/** The address to record, after the page's transformUrl hook. */
export const target = (url: URL, type: TargetType) =>
  S.target_ ? S.target_(url, type) : url;

/** Only the part after # can differ. */
export const samePage = (url: URL) =>
  url.origin == location.origin &&
  url.pathname == location.pathname &&
  url.search == location.search;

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
    for (const feature of ORDER)
      if (
        handlers[feature] &&
        !off(feature) &&
        handlers[feature]!({
          path_: path,
          link_: link as HTMLAnchorElement,
          url_: url,
          event_: click,
        })
      )
        return;
  });
