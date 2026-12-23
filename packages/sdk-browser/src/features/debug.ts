// Debug logs record kinds and HTTP statuses only: never tokens, identities
// or property values. Called inside capture/delivery error isolation.
import { api, options, S } from "../kernel";

let enabled: unknown;
S.log_ = (type, status) =>
  (enabled || options().debug) &&
  console.log("[InsightFlare]", type, status ?? "");
api.debug = () => (enabled = 1);
