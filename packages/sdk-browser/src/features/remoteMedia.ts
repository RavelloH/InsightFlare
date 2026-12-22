import { capture, live, off, S, syncMode } from "../kernel";
import type { MediaObservation, ObservePlayer } from "../client";
import type { HtmlMediaConfig } from "@insightflare/sdk-config/media";
import type {
  MediaEventName,
  RemoteMediaProvider,
} from "@insightflare/sdk-core/media";

const claims = new WeakMap<HTMLIFrameElement, object>();
let budget: number[] = [];
let visibility = 0;
let listening = false;
const delivery = (epoch: number, provider: RemoteMediaProvider) => () =>
  live(epoch) && privacy(provider);
function privacy(provider: RemoteMediaProvider) {
  return (
    S.mode_ === "active" &&
    !off(provider) &&
    !/^(1|yes)$/i.test(String(navigator.doNotTrack).trim()) &&
    (navigator as Navigator & { globalPrivacyControl?: boolean })
      .globalPrivacyControl !== true
  );
}
function milliseconds(value?: number) {
  if (typeof value !== "number") return;
  const ms = Math.round(value * 1000);
  if (ms >= 0 && ms <= 86_400_000) return ms;
}
export function observerFor(
  provider: RemoteMediaProvider,
  config: HtmlMediaConfig | undefined,
): ObservePlayer {
  return (iframe, key) => {
    syncMode();
    if (
      !privacy(provider) ||
      !config?.mediaKeys.includes(key) ||
      !iframe ||
      !(iframe instanceof window.HTMLIFrameElement) ||
      iframe.ownerDocument !== document ||
      !iframe.isConnected ||
      iframe.closest("[data-insightflare-ignore],[data-insightflare-private]")
    )
      return;
    if (!listening) {
      listening = true;
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) visibility++;
      });
    }
    const epoch = S.epoch_,
      claim = {},
      permit = delivery(epoch, provider);
    let lastVisibility = visibility;
    claims.set(iframe, claim);
    let started = false,
      running = false,
      ended = false,
      errored = false,
      seen = 0,
      lastPause = -Infinity;
    let previous: number | undefined,
      lastTime = 0,
      lastDuration: number | undefined,
      terminal = false;
    const reset = () => {
      previous = undefined;
      lastDuration = undefined;
      terminal = false;
    };
    const destroy = () => {
      if (claims.get(iframe) === claim) claims.delete(iframe);
      reset();
    };
    function emit(
      name: MediaEventName,
      duration?: number,
      position?: number,
      extra?: Record<string, string | number>,
    ) {
      const now = performance.now();
      budget = budget.filter((t) => now - t < 60_000);
      if (budget.length >= 60) return;
      budget.push(now);
      // A fact already captured need not retain the iframe. Only the live privacy
      // generation gates queued delivery, not player mount lifetime.
      capture(
        {
          kind: "event",
          name,
          identity: { kind: "standalone" },
          properties: {
            provider,
            mediaType: "video",
            mediaKey: key,
            ...(duration === undefined ? {} : { durationMs: duration }),
            ...(position === undefined ? {} : { positionMs: position }),
            ...extra,
          },
        },
        null,
        Date.now(),
        {
          context: {
            hostname: location.hostname,
            pathname: "/__insightflare_path_withheld__",
          },
          permitted: permit,
        },
      );
    }
    function observe(e: MediaObservation) {
      if (
        !live(epoch) ||
        !privacy(provider) ||
        claims.get(iframe) !== claim ||
        !iframe.isConnected ||
        iframe.closest("[data-insightflare-ignore],[data-insightflare-private]")
      ) {
        destroy();
        return;
      }
      if (lastVisibility !== visibility) {
        lastVisibility = visibility;
        reset();
      }
      if (document.hidden) {
        reset();
        return;
      }
      if (e.kind === "buffering" || e.kind === "seeking") {
        running = false;
        reset();
        return;
      }
      if (e.kind === "error") {
        if (!errored) {
          errored = true;
          emit("#media_error", undefined, undefined, {
            errorCode:
              typeof e.code === "string" &&
              [
                "aborted",
                "network",
                "decode",
                "unsupported",
                "provider",
                "unknown",
              ].includes(e.code)
                ? e.code
                : "provider",
          });
        }
        running = false;
        reset();
        return;
      }
      // Only pick bounded measurements explicitly provided by the adapter.
      const sample = e as {
        duration?: number;
        position?: number;
        rate?: number;
      };
      const duration = milliseconds(sample.duration) || undefined;
      const current =
        duration === undefined ? undefined : milliseconds(sample.position);
      const position =
        duration === undefined || current === undefined
          ? undefined
          : Math.min(current, duration);
      const now = performance.now();
      if (e.kind === "playing") {
        if (!started || ended) {
          started = true;
          ended = errored = false;
          seen = 0;
          lastPause = -Infinity;
          reset();
          emit("#media_start", duration, position);
        }
        if (!running) {
          running = true;
          reset();
        }
      } else if (!started || ended) return;
      if (e.kind === "pause") {
        if (!running) return;
        running = false;
        reset();
        if (config?.reportPause && now - lastPause >= 5_000) {
          lastPause = now;
          emit("#media_pause", duration, position);
        }
        return;
      }
      if (running && duration !== undefined && position !== undefined) {
        const elapsed = now - lastTime,
          rate = sample.rate ?? 1;
        if (
          previous !== undefined &&
          duration === lastDuration &&
          elapsed > 0 &&
          elapsed <= 2_200 &&
          position > previous &&
          rate >= 0.25 &&
          rate <= 4 &&
          position - previous <= elapsed * rate + 100
        ) {
          for (const step of config?.milestones ?? []) {
            const bit = 1 << (step / 25);
            if (
              seen & bit ||
              previous * 100 >= duration * step ||
              position * 100 < duration * step
            )
              continue;
            if (step === 100) {
              terminal = true;
              continue;
            }
            seen |= bit;
            emit("#media_progress", duration, position, { milestone: step });
          }
        } else if (
          previous !== undefined &&
          (position !== previous || lastDuration !== duration)
        )
          terminal = false;
        previous = position;
        lastTime = now;
        lastDuration = duration;
      } else reset();
      if (e.kind === "ended") {
        if (
          running &&
          terminal &&
          position === duration &&
          position !== undefined
        )
          emit("#media_progress", duration, position, { milestone: 100 });
        running = false;
        ended = true;
        reset();
        emit("#media_end", duration, position);
      }
    }
    return { observe, destroy };
  };
}
