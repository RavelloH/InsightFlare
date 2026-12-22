import { Hono } from "hono";

import {
  handleCollectOptionsRequest,
  handleCollectRequest,
} from "@/lib/edge/collector/collect";
import {
  handleSubmitOptionsRequest,
  handleSubmitRequest,
} from "@/lib/edge/collector/submit";
import type { AppEnv } from "@/lib/hono/types";
export const collectRoutes = new Hono<AppEnv>();
collectRoutes.options("/collect", (c) =>
  handleCollectOptionsRequest(c.req.raw),
);
collectRoutes.options("/submit", (c) =>
  handleSubmitOptionsRequest(c.req.raw, c.env),
);
collectRoutes.post("/submit", (c) =>
  handleSubmitRequest(
    c.req.raw,
    c.env,
    c.executionCtx as unknown as ExecutionContext,
    new URL(c.req.raw.url),
    c.get("observabilityLogger"),
  ),
);
collectRoutes.post("/collect", (c) =>
  handleCollectRequest(
    c.req.raw,
    c.env,
    c.executionCtx as unknown as ExecutionContext,
    new URL(c.req.raw.url),
    c.get("observabilityLogger"),
  ),
);
