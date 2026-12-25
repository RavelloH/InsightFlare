import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import {
  cleanCommerce,
  isCommerceEvent,
} from "@insightflare/sdk-core/commerce";
import { api, off } from "../kernel";
import { onLayer } from "./layer";
import { record } from "./record";

declare const cfg: RuntimeConfig;
const FEATURE = "commerce";
const { layerName, recordValue } = cfg.commerce!;

const send = (event: string, data: object) =>
  record(
    FEATURE,
    event,
    cleanCommerce(data as Record<string, unknown>, recordValue),
  );

onLayer(layerName, (event, data) => {
  if (!isCommerceEvent(event) || off(FEATURE)) return;
  const { ecommerce } = data;
  send(event, ecommerce && typeof ecommerce == "object" ? ecommerce : data);
  return true;
});

api.reportCommerce = (event, data) =>
  isCommerceEvent(event) &&
  !!data &&
  typeof data == "object" &&
  send(event, data);
