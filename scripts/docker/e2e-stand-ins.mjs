// Only for the E2E tests, never in normal use: what the local Cloudflare
// runtime also pretends, so that the tests behind these two gaps can run.
import { WorkerEntrypoint } from "cloudflare:workers";

/** In place of Analytics Engine: accepts data points and drops them. */
export default class extends WorkerEntrypoint {
  writeDataPoint() {}
}
