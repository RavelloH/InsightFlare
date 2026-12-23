// UA Client Hints (v6 set), read only while collection is active and
// forgotten when it stops. The initial pageview waits up to 200 ms for the
// high-entropy values; a late result only lands in its own generation.
import type { CollectUaClientHints as Hints } from "@insightflare/sdk-core/collect-batch-v1";
import { live, off, S } from "../kernel";

const keys = [
  "brands",
  "mobile",
  "platform",
  "fullVersionList",
  "platformVersion",
  "model",
  "formFactors",
] as const;
let hints: Hints | undefined;
// Copy only the collector's known fields. High-entropy results include the
// low-entropy ones.
const pick = (source: Hints, epoch: number) => {
  const next: Hints = {};
  for (const key of keys) (next as Record<string, unknown>)[key] = source[key];
  if (live(epoch)) hints = next;
};
S.hints_ = () => (off("hints") ? undefined : hints);
S.modes_.push((mode) => {
  if (mode != "active") hints = S.ready_ = undefined;
  else if (!hints && !off("hints")) {
    const epoch = S.epoch_;
    const ua = (
      navigator as Navigator & {
        userAgentData?: Hints & {
          getHighEntropyValues(keys: string[]): Promise<Hints>;
        };
      }
    ).userAgentData;
    if (ua) {
      pick(ua, epoch);
      // Reading page-owned values may have changed consent.
      if (live(epoch))
        S.ready_ = new Promise((done) => {
          setTimeout(done, 200);
          // A promise-returning Web IDL method rejects instead of throwing.
          ua.getHighEntropyValues(keys.slice(3))
            .then((high) => pick(high, epoch), done)
            .then(done);
        });
    }
  }
});
