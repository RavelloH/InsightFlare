import type { MouseEvent } from "react";

// The whole path: a team may also be called "invite" (/en/app/invite).
const TOKEN_FRAGMENT_AUTH_ROUTE_RE =
  /^(?:\/[^/]+)?\/(?:invite|reset-password)\/?$/;

export const MAIN_CONTENT_ID = "main-content";

/**
 * Inline pre-hydration click handler for the root skip link.
 * Moves focus to `#main-content` without mutating `window.location.hash` even
 * if activated via keyboard before React hydration completes.
 */
export const SKIP_LINK_INIT_SCRIPT = `(function(){if(globalThis.__insightflareSkipLinkBound)return;globalThis.__insightflareSkipLinkBound=true;document.addEventListener('click',function(e){var t=e.target;var a=t&&t.closest?t.closest('a[data-skip-to-main="true"]'):null;if(!a)return;var m=document.getElementById('${MAIN_CONTENT_ID}');if(!m)return;e.preventDefault();m.focus();});})()`;

/**
 * Routes whose primary authentication token is carried in `window.location.hash`
 * (`#token=...`). These standalone auth pages render `<main id="main-content">`
 * as their sole landmark with no preceding header or navigation to bypass, so
 * omitting the root `<a href="#main-content">` guarantees that native fragment
 * navigation can never overwrite the token fragment.
 */
export function isTokenFragmentAuthRoute(pathname: string): boolean {
  return TOKEN_FRAGMENT_AUTH_ROUTE_RE.test(pathname);
}

export function focusMainContentTarget(doc: Document = document): boolean {
  const target = doc.getElementById(MAIN_CONTENT_ID);
  if (!(target instanceof HTMLElement)) return false;
  target.focus();
  return true;
}

export function handleSkipToMainContent(
  event: MouseEvent<HTMLAnchorElement>,
): void {
  if (focusMainContentTarget(event.currentTarget.ownerDocument)) {
    event.preventDefault();
  }
}
