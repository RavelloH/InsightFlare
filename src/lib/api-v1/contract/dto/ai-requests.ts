import { AI_REQUEST_ISO_DATETIME } from "@insightflare/sdk-core/ai-request-protocol";
import { z } from "zod";

import {
  AI_REQUEST_LIMITS,
  AI_REQUEST_OUTCOMES,
  AI_REQUEST_REASONS,
} from "@/lib/edge/ai-requests/protocol";

const requestSchema = z.object({
  requestId: z
    .string()
    .regex(/^[a-zA-Z0-9._:-]{1,128}$/u)
    .describe("Stable request identity within this site. Reuse when retrying."),
  occurredAt: z
    .union([
      z.number().int().positive(),
      z.iso.datetime({ offset: true }).regex(AI_REQUEST_ISO_DATETIME),
    ])
    .optional()
    .describe(
      "A millisecond timestamp or an ISO datetime with timezone, whole seconds and up to three fractional digits. Defaults to first receipt.",
    ),
  hostname: z
    .string()
    .min(1)
    .max(255)
    .optional()
    .describe(
      "An authorized hostname. Required for sites configured with multiple hostnames.",
    ),
  path: z
    .string()
    .min(1)
    .max(1024)
    .describe(
      "Absolute path without query or fragment, up to 3072 UTF-8 bytes.",
    ),
  status: z.number().int().min(100).max(599),
  userAgent: z
    .string()
    .min(1)
    .max(1024)
    .describe(
      "User agent used to classify the request. The original value is discarded.",
    ),
  ip: z
    .string()
    .min(1)
    .max(45)
    .optional()
    .describe(
      "IPv4 or IPv6 observed by your trusted origin or proxy. Used to compare with published crawler networks and discarded before storage.",
    ),
  method: z.string().max(255).optional(),
  contentType: z.string().max(255).optional(),
  cacheStatus: z.string().max(255).optional(),
  responseBytes: z.number().nonnegative().optional(),
  durationMs: z.number().nonnegative().optional(),
});

export const AiRequestsRequestSchema = z.object({
  siteId: z.string().min(1).max(120),
  version: z.literal(1).optional(),
  requests: z.array(requestSchema).min(1).max(AI_REQUEST_LIMITS.items),
});

export const AiRequestsResponseSchema = z
  .object({
    data: z
      .object({
        durability: z.enum(["accepted", "none"]),
        accepted: z.number().int().min(0),
        duplicate: z.number().int().min(0),
        ignored: z.number().int().min(0),
        rejected: z.number().int().min(0),
        results: z.array(
          z
            .object({
              index: z.number().int().min(0),
              requestId: z.string().nullable(),
              status: z.enum(AI_REQUEST_OUTCOMES),
              error: z.enum(AI_REQUEST_REASONS).optional(),
            })
            .strict(),
        ),
      })
      .strict(),
    meta: z
      .object({
        requestId: z.string().min(1),
        generatedAt: z.string().datetime({ offset: true }),
      })
      .strict(),
  })
  .strict();
