import type { CapturePluginId } from "@insightflare/sdk-config/plugins";
import type { HookRecord } from "@insightflare/sdk-core/hook-record";
import type { MediaErrorCode } from "@insightflare/sdk-core/media";

/** Bind only an iframe already owned and instrumented by the application. Times are in seconds. */
export type MediaObservation =
  | {
      kind: "playing" | "progress" | "pause" | "ended";
      position?: number;
      duration?: number;
      rate?: number;
    }
  | { kind: "seeking" | "buffering" }
  | { kind: "error"; code?: MediaErrorCode };
export interface MediaObserver {
  observe(event: MediaObservation): void;
  destroy(): void;
}
export type ObservePlayer = (
  iframe: HTMLIFrameElement,
  key: string,
) => MediaObserver | undefined;

import type { FormFailure } from "@insightflare/sdk-core/form-events";
import type { ShareResult } from "@insightflare/sdk-core/link-events";
import type { UiAction, UiType } from "@insightflare/sdk-core/page-events";
export type {
  HookContext,
  HookEventRecord,
  HookPageviewRecord,
  HookRecord,
  HookVisitRecord,
} from "@insightflare/sdk-core/hook-record";
export type TrackerMode = "active" | "pending" | "disabled";

export type UrlContextType = "page" | "internal" | "outbound" | "download";

/** Rewrites a URL before it is recorded, never the real navigation. The path
 * can change; query parameters and the hash can only be removed, and are already
 * missing if the site does not record them. The site must enable client URL
 * rewriting first. Null, invalid output or an exception drops the affected
 * record instead of sending the original URL. */
export type TransformUrlHook = (
  url: URL,
  context: Readonly<{ type: UrlContextType }>,
) => URL | string | null;

/** Edits or vetoes one record. The page title can change, and so can the name
 * and properties of your own events. Changing anything else drops the record,
 * as do an exception and a missing, null or false result. */
export type BeforeSendHook = (
  record: HookRecord,
) => HookRecord | null | false | void;

/** The page's `window.insightflareOptions`; later edits apply. */
export interface InsightFlareOptions {
  mode?: TrackerMode;
  /** Installed plugins to keep off on this page. */
  disable?: readonly CapturePluginId[];
  transformUrl?: TransformUrlHook;
  beforeSend?: BeforeSendHook;
}

export type FormAttemptResult = (
  outcome: "success" | "failure",
  reason?: FormFailure,
) => boolean;

/** A true track/trackOnce result means local admission, not server acceptance. */
export interface InsightFlareClient {
  readonly version: "7";
  readonly siteId: string;
  track(eventName: string, eventData?: unknown): boolean;
  trackOnce(eventName: string, eventData?: unknown): boolean;
  page(): void;
  identify(userId: string, options?: { name?: string }): void;
  reset(): void;
  setGlobalProperties(properties: Record<string, unknown>): void;
  clearGlobalProperties(): void;
  /** Reports that the page the visitor wanted does not exist. Pass its path if
   * the address has changed since, for example after a redirect. Counts once per
   * page view. */
  reportNotFound?(path?: string): boolean;
  /** Reports a download that a script starts, by a name you choose. */
  reportFileDownload?(name: string): boolean;
  /** Reports files that the visitor dropped on this element. Call it in the
   * drop event. It does not mean that they were uploaded. */
  reportFileDrop?(element: Element, event: DragEvent): boolean;
  /** For a component that does not show its state in attributes. Call it when
   * the visitor uses the component, and the result once it has changed. */
  beginUiInteraction?(
    name: string,
    type?: UiType,
  ): ((action: UiAction) => boolean) | undefined;
  /** Explicit, optional observation at an application-owned tool handler boundary. */
  reportCommerce?(
    action: import("@insightflare/sdk-config/commerce-bridge").CommerceAction,
    input: Readonly<Record<string, unknown>>,
  ): boolean;
  reportDataLayer?(
    source: string,
    input: Readonly<Record<string, unknown>>,
  ): boolean;
  reportPwaPrompt?(
    prompt: object,
    outcome: "shown" | "accepted" | "dismissed",
  ): boolean;
  reportPwaInstalled?(evidence: object): boolean;
  /** Reports what is about to be printed. Call it just before print(). */
  reportPrintDialog?(name?: string): boolean;
  beginWebMcpCall?(
    toolKey: string,
  ):
    | ((
        outcome: "success" | "failure" | "cancelled" | "unknown",
        errorCode?:
          "validation" | "permission" | "timeout" | "execution" | "unknown",
      ) => boolean)
    | undefined;
  /** Reports that the visitor wants to share the page, then how it ended. */
  beginShare?(channel: string): ((result: ShareResult) => boolean) | undefined;
  setAnalyticsConsent?(
    category: string,
    state: "unknown" | "granted" | "denied",
  ): void;
  getAnalyticsConsent?(): {
    state: "unknown" | "granted" | "denied";
    timedOut: boolean;
  };
  /** Reports the result of sending a form. A submission by the browser is
   * already recorded; for any other, call it when the visitor sends the form. */
  beginFormAttempt?(form: HTMLFormElement): FormAttemptResult | undefined;
  /** Reports a copy that a script made, for example with a copy button. Pass the
   * element that shows what was copied. */
  reportCopy?(element: Element): boolean;
  /** Adds the result count to a search, or reports a search that the page does
   * not show. Call it as soon as the results arrive: a search is held for up to
   * 3 seconds, and false means it was already recorded without the count. */
  reportSiteSearch?(result: { query: string; resultCount?: number }): boolean;
  observeYouTubePlayer?: ObservePlayer;
  observeVimeoPlayer?: ObservePlayer;
  /** Sends queued records now; does nothing without the queue plugin. */
  flush(): void;
  /** Turns on console logs; does nothing without the debug plugin. */
  debug(): void;
  /** ID of the page visit that track() would attach to now, for example to
   * save with an order so that your server can report the purchase with it.
   * Null without a visit and unless the mode is active. Every SPA route starts
   * a new visit, so read it when you need it instead of keeping it. */
  getVisitId(): string | null;
  setMode(mode: TrackerMode): void;
  getMode(): TrackerMode;
}
