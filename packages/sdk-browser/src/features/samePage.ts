/** Only the part after # can differ. */
export const samePage = (url: URL) =>
  url.origin == location.origin &&
  url.pathname == location.pathname &&
  url.search == location.search;
