import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import {
  cleanEventName,
  cleanExternalFields,
} from "@insightflare/sdk-core/external-auto";
import { mapFields } from "@insightflare/sdk-core/external-map";
import { S } from "../kernel";
import { onLayer } from "./layer";
import { record, viewOf } from "./record";

declare const cfg: RuntimeConfig;
const FEATURE = "dataLayer";
const { layerName, mode, excludeEvents, rules } = cfg.dataLayer!;
let names = new Set<string>();
let view: string | undefined;

onLayer(layerName, (event, data) => {
  const dropped: string[] = [];
  let name = cleanEventName(event);
  let fields: object;
  if (mode == "mapped") {
    const rule = rules.find((item) => item.source == event);
    if (!rule) return;
    name = rule.target;
    fields = mapFields(data, rule.fields);
  } else {
    if (!name || excludeEvents.includes(name)) return;
    fields = cleanExternalFields(data, (field) => dropped.push(field));
  }
  if (view != viewOf(S.visit_)) {
    view = viewOf(S.visit_);
    names = new Set();
  }
  // Some sites put a number into the name of each event.
  if (!names.has(name) && names.size > 19) return;
  if (
    record(FEATURE, name, fields, undefined, undefined, 100) &&
    names.add(name) &&
    dropped[0]
  )
    S.log_?.(`${name}: left out ${dropped.join(", ")}`);
});
