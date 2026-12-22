import { capture, live, off, S } from "../kernel";
export const activityPermitted = (feature: string) =>
  S.mode_ === "active" &&
  !off(feature) &&
  !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
  (navigator as Navigator & { globalPrivacyControl?: boolean })
    .globalPrivacyControl !== true;
export function recordActivity(
  feature: string,
  name: string,
  properties: Record<string, string | boolean | number>,
) {
  const epoch = S.epoch_;
  return (
    activityPermitted(feature) &&
    !!capture(
      { kind: "event", name, identity: { kind: "standalone" }, properties },
      null,
      Date.now(),
      {
        context: {
          hostname: location.hostname,
          pathname: "/__insightflare_path_withheld__",
        },
        permitted: () => live(epoch) && activityPermitted(feature),
      },
    )
  );
}
