// The array a site fills for its tag manager. Reads along without changing what
// is in it or what anybody else gets from it.
import { allowed, off, S, syncMode } from "../kernel";

type Data = Record<string, unknown>;
/** True if the event is this plugin's, whether or not it was recorded. */
type Handler = (event: string, data: Data) => boolean | void;

const page = window as unknown as Record<string, unknown[] | undefined>;
const handlers: Record<string, Handler[]> = {};
const watched = new WeakSet<object>();
/** Until the first automatic page view, there is no visit they could belong to. */
let early: Array<[epoch: number, name: string, item: unknown]> = [];

function read(name: string, item: unknown) {
  try {
    syncMode();
    if (!allowed() || !item || typeof item != "object") return;
    if (!S.visit_ && S.auto_ && !S.hadVisit_ && !off("pageview"))
      return void early.push([S.epoch_, name, item]);
    // gtag("event", name, data), or an object that has the name in it.
    const call = item as unknown[];
    const [event, data] =
      call[0] == "event"
        ? [call[1], call[2] ?? {}]
        : [(item as Data).event, item];
    if (
      typeof event == "string" &&
      !/^\s*(?:[#@]|gtm\.|$)/.test(event) &&
      typeof data == "object"
    )
      handlers[name].some((handler) => handler(event.trim(), data as Data));
  } catch {
    // Never the site's problem.
  }
}

function watch(name: string, create?: boolean) {
  const layer = page[name] ?? (create ? (page[name] = []) : undefined);
  if (!Array.isArray(layer) || watched.has(layer)) return;
  watched.add(layer);
  const { push } = layer;
  layer.push = function (...items: unknown[]) {
    const result = push.apply(this, items);
    for (const item of items) read(name, item);
    return result;
  };
  for (const item of layer.slice()) read(name, item);
}

const nextVisit = S.onVisit_;
S.onVisit_ = (visit) => {
  nextVisit?.(visit);
  const items = early;
  early = [];
  for (const [epoch, name, item] of items)
    if (epoch == S.epoch_) read(name, item);
};

{
  const nextSkip = S.onSkip_;
  S.onSkip_ = () => {
    nextSkip?.();
    early = [];
  };
}

/** Handlers are asked in the order they were added. */
export function onLayer(name: string, handler: Handler) {
  if (handlers[name]) return void handlers[name].push(handler);
  handlers[name] = [handler];
  let started: unknown;
  S.modes_.push(() => {
    if (!allowed()) early = [];
    if (started) return;
    started = 1;
    // Many sites set the array up later, and some replace it.
    const loaded = document.readyState == "complete";
    watch(name, loaded);
    if (loaded) return;
    addEventListener("DOMContentLoaded", () => watch(name));
    addEventListener("load", () => watch(name, true));
  });
}
