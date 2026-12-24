// Site search: results pages, search forms and boxes that search as you type.
// One search can show up in several of these ways and in the site's own report
// of the result count, so each is held briefly and sent once.
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import {
  cleanQuery,
  excludesPath,
  normalizeQuery,
} from "@insightflare/sdk-core/privacy";
import type { SiteSearchMethod } from "@insightflare/sdk-core/site-search";
import {
  allowed,
  api,
  capture,
  identityOf,
  off,
  S,
  settle,
  syncMode,
  type Visit,
} from "../kernel";
import { hideHooks } from "./hide";
import { listen } from "./listen";

declare const cfg: RuntimeConfig;
const FEATURE = "siteSearch";
const search = cfg.siteSearch!;
const HOLD_MS = 3000;
const MAX_PER_VISIT = 50;
const SEARCH_KEY = "__insightflare_search_" + cfg.site + "__";
const BOX =
  'input[type="search"],input[role="searchbox"]' +
  ['[role="search"]', "search"]
    .map((area) => `,${area} input:not([type]),${area} input[type="text"]`)
    .join("");

/** Digests of a term and of its results page, which may not be known yet. */
type Mark = [term: string, page?: string];
interface Search {
  method_: SiteSearchMethod;
  term_: string;
  query_?: string;
  count_?: number;
  mark_: Mark;
  visit_?: Visit | null;
  at_: number;
  epoch_: number;
}

let held: Search | undefined;
let holding: ReturnType<typeof setTimeout>;
let last: Mark | undefined;
/** The search box the visitor typed into since the last search. */
let typed: HTMLInputElement | undefined;
let countedVisit: string | undefined;
let sent = 0;
let started = false;

function digest(text: string) {
  let hash = 5381;
  for (let i = 0; i < text.length; i++)
    hash = (Math.imul(hash, 33) ^ text.charCodeAt(i)) >>> 0;
  return hash.toString(36);
}

/** The last search outlives a page, so a reload or the results page of a form
 * is not another search. Only digests are kept, and only for this tab. */
function remember(mark?: Mark) {
  last = mark;
  if (!search.storage) return;
  try {
    if (mark) sessionStorage.setItem(SEARCH_KEY, mark.join("."));
    else sessionStorage.removeItem(SEARCH_KEY);
  } catch {
    // Without storage, a reload counts again.
  }
}

function recall() {
  if (!last && search.storage)
    try {
      const [term, page] = (sessionStorage.getItem(SEARCH_KEY) ?? "").split(
        ".",
      );
      if (term) last = [term, page || undefined];
    } catch {
      // As above.
    }
  return last;
}

const same = (known: Mark | undefined, mark: Mark) =>
  known &&
  known[0] == mark[0] &&
  (!mark[1] || !known[1] || known[1] == mark[1]);

function send() {
  syncMode();
  clearTimeout(holding);
  const item = held;
  held = undefined;
  if (!item || item.epoch_ != S.epoch_ || off(FEATURE)) return;
  const visit = item.visit_ || S.visit_;
  if (visit?.id_ != countedVisit) {
    countedVisit = visit?.id_;
    sent = 0;
  }
  if (
    sent < MAX_PER_VISIT &&
    capture(
      {
        kind: "event",
        name: "#site_search",
        identity: identityOf(visit),
        properties: {
          ...(item.query_ ? { query: item.query_ } : {}),
          method: item.method_,
          ...(item.count_ === undefined ? {} : { resultCount: item.count_ }),
        },
      },
      visit,
      item.at_,
    )
  ) {
    sent++;
    remember(item.mark_);
  }
}

/** False if this search was already counted or may not be recorded. */
function found(
  method: SiteSearchMethod,
  value: string,
  page?: string,
  masked?: boolean,
  count?: number,
) {
  const term = normalizeQuery(value);
  if (
    !term ||
    !allowed() ||
    off(FEATURE) ||
    excludesPath(search.excludePaths, page ?? location.pathname)
  )
    return false;
  if (held && held.epoch_ != S.epoch_) held = undefined;
  const mark: Mark = [digest(term), page && digest(page)];
  if (held) {
    if (same(held.mark_, mark)) {
      held.mark_[1] ??= mark[1];
      held.count_ = count ?? held.count_;
      // Leaving the box to press the button is part of submitting the form.
      if (held.method_ == "input" && method == "form") held.method_ = method;
      if (masked) held.query_ = undefined;
      return true;
    }
    // Terms seen while someone is still typing are one search.
    const shorter = held.term_.startsWith(term);
    // Results for an earlier term can arrive late.
    if (shorter && method == "app") return false;
    if (held.method_ != "form" && (shorter || term.startsWith(held.term_)))
      held = undefined;
    else send();
  }
  clearTimeout(holding);
  const known = recall();
  if (same(known, mark)) {
    if (!known![1] && mark[1]) remember(mark);
    return false;
  }
  held = {
    method_: method,
    term_: term,
    query_: search.recordQuery && !masked ? cleanQuery(value) : undefined,
    count_: count,
    mark_: mark,
    visit_: S.visit_,
    at_: Date.now(),
    epoch_: S.epoch_,
  };
  // Outside a visit nothing ties a held search to its page, unless the first
  // visit is about to start.
  if (S.visit_ || (S.auto_ && !S.hadVisit_ && !off("pageview")))
    holding = setTimeout(send, HOLD_MS);
  else send();
  return true;
}

function observe(href: string) {
  const { pathname, searchParams } = new URL(href);
  for (const param of search.params) {
    const value = searchParams.get(param);
    if (value?.trim()) return void found("url", value, pathname);
  }
}

function fromBox(method: SiteSearchMethod, box: Element, value: string) {
  if (!box.closest("[data-insightflare-ignore],[data-insightflare-private]"))
    found(method, value, undefined, !!box.closest("[data-insightflare-mask]"));
}

listen("submit", FEATURE, (event) => {
  const form = event.target as HTMLFormElement;
  const box = event.isTrusted && form.querySelector<HTMLInputElement>(BOX);
  if (!box) return;
  const { value } = box;
  typed = undefined;
  // Let the page's own handlers run first.
  setTimeout(() => {
    if (
      event.defaultPrevented ||
      form.method != "get" ||
      !search.params.includes(box.name)
    )
      fromBox("form", box, value);
    // The browser opens a results page, and the search counts there.
    else if (held?.method_ == "input") held = undefined;
  });
});

if (search.instant) {
  const done = (box: HTMLInputElement) => {
    typed = undefined;
    if (Array.from(normalizeQuery(box.value)).length > 1)
      fromBox("input", box, box.value);
  };
  listen("input", FEATURE, (event) => {
    const target = event.target as Element;
    if (event.isTrusted && target.matches?.(BOX))
      typed = target as HTMLInputElement;
  });
  listen("focusout", FEATURE, (event) => {
    if (event.isTrusted && typed && event.target == typed) done(typed);
  });
  listen("keydown", FEATURE, (event) => {
    const box = typed;
    if (
      event.isTrusted &&
      box &&
      event.target == box &&
      (event as KeyboardEvent).key == "Enter" &&
      !(event as KeyboardEvent).isComposing
    )
      // A form that is submitted takes over.
      setTimeout(() => {
        if (typed == box) done(box);
      });
  });
}

api.reportSiteSearch = (result) => {
  settle();
  const { query, resultCount } = result || {};
  return (
    typeof query == "string" &&
    (resultCount === undefined ||
      (Number.isSafeInteger(resultCount) && resultCount >= 0)) &&
    found("app", query, undefined, false, resultCount)
  );
};

const nextVisit = S.onVisit_;
S.onVisit_ = (visit) => {
  nextVisit?.(visit);
  observe(visit.href_);
};
// Also routes that open no visit because the site ignores query parameters.
S.route_ = observe;
hideHooks.push(send);
S.modes_.push((mode) => {
  if (mode == "disabled") {
    held = typed = undefined;
    remember();
  } else if (!started && allowed() && (!S.auto_ || off("pageview"))) {
    started = true;
    observe(location.href);
  }
});
