// Runs inside workerd, for the E2E tests only.
import { WorkerEntrypoint } from "cloudflare:workers";

/** In place of Analytics Engine: accepts data points and drops them. */
export default class extends WorkerEntrypoint {
  writeDataPoint() {}
}
