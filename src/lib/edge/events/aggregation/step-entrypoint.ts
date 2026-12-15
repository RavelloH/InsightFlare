import { WorkerEntrypoint } from "cloudflare:workers";

import { createDatabaseRuntime } from "@/lib/db";
import type { Env } from "@/lib/edge/types";

import {
  type AggregationStepRequest,
  type AggregationStepResponse,
  executeAggregationSteps,
} from "./loopback";

/**
 * Same-Worker loopback entrypoint (`ctx.exports.EventAggregationStep`). It is
 * only reachable through the automatically configured loopback binding; it adds
 * no public route, Durable Object, Queue or separate deployment. Each RPC is a
 * separate invocation, so the aggregation step is accounted on its own.
 */
export class EventAggregationStep extends WorkerEntrypoint<Env> {
  runSteps(request: AggregationStepRequest): Promise<AggregationStepResponse> {
    return executeAggregationSteps(createDatabaseRuntime(this.env.DB), request);
  }
}
