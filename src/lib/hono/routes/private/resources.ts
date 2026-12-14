import { Hono } from "hono";

import { handleSiteMetaRequest } from "@/lib/edge/resources/site-meta";
import {
  checkFetchMetadata,
  checkOriginOrReferer,
} from "@/lib/hono/middleware/public-api-gate";
import type { AppEnv } from "@/lib/hono/types";

export const privateResourceRoutes = new Hono<AppEnv>();
privateResourceRoutes.get("/site-meta", (c) => {
  const request = c.req.raw;
  // Unlike ordinary reads, a cache miss can initiate an outbound fetch.
  // Prevent browser navigation/subresource requests from other origins.
  if (
    checkFetchMetadata(request) === "fail" ||
    ((request.headers.has("origin") || request.headers.has("referer")) &&
      !checkOriginOrReferer(request))
  )
    return c.json({ ok: false, error: "Forbidden" }, 403);
  return handleSiteMetaRequest(request);
});
