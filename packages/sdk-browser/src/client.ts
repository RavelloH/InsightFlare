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

import type {
  AnchorAction,
  UiAction,
  UiState,
} from "@insightflare/sdk-core/anchor-ui";
export type TrackerMode = "active" | "pending" | "disabled";

export interface InsightFlareV6Client {
  readonly version: "6";
  readonly siteId: string;
  track(eventName: string, eventData?: unknown): void;
  trackOnce(eventName: string, eventData?: unknown): void;
  identify(userId: string, options?: { name?: string }): void;
  reset(): void;
  setGlobalProperties(properties: Record<string, unknown>): void;
  clearGlobalProperties(): void;
  debug(): void;
}

export type FormAttemptResult = (
  outcome: "success" | "failure",
  reason?: "validation" | "network" | "server" | "unknown",
) => boolean;

/** A true track/trackOnce result means local admission, not server acceptance. */
export interface InsightFlareV7Client extends Omit<
  InsightFlareV6Client,
  "version" | "track" | "trackOnce"
> {
  readonly version: "7";
  track(eventName: string, eventData?: unknown): boolean;
  trackOnce(eventName: string, eventData?: unknown): boolean;
  page(): void;
  /** Reports a not-found view. A local-only key can distinguish views at the same URL. */
  reportNotFound?(viewKey?: string): boolean;
  /** Records intent for a configured stable file key, never a completed transfer. */
  reportFileDownload?(fileKey: string): boolean;
  /** Records intent from a trusted drop on a marked, opted-in target, never an upload. */
  reportFileDrop?(target: Element, event: DragEvent): boolean;
  /** Call only after an approved same-page navigation actually occurred. */
  reportAnchorNavigation?(anchorKey: string, action: AnchorAction): boolean;
  /** Snapshot the prior state at the user action; complete only on a real state change. */
  beginUiInteraction?(
    componentKey: string,
    previous: UiState,
  ):
    | ((action: UiAction, next: UiState, optionKey?: string) => boolean)
    | undefined;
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
  reportPrintDialog?(
    action: "dialog_opened" | "dialog_closed",
    contentKey?: string,
  ): boolean;
  beginWebMcpCall?(
    toolKey: string,
  ):
    | ((
        outcome: "success" | "failure" | "cancelled" | "unknown",
        errorCode?:
          "validation" | "permission" | "timeout" | "execution" | "unknown",
      ) => boolean)
    | undefined;
  beginShare?(
    channel: string,
    contentKey?: string,
  ): ((outcome: "completed" | "failed" | "cancelled") => boolean) | undefined;
  setAnalyticsConsent?(
    category: string,
    state: "unknown" | "granted" | "denied",
  ): void;
  getAnalyticsConsent?(): {
    state: "unknown" | "granted" | "denied";
    timedOut: boolean;
  };
  beginFormAttempt?(
    form: HTMLFormElement,
    nativeEvent?: Event,
  ): FormAttemptResult | undefined;
  beginCopy?(
    element: Element,
  ): ((outcome: "intent" | "confirmed") => boolean) | undefined;
  /** Confirm an app or marked-form search; executionKey stays local and must be non-personal. */
  reportSiteSearch?(result: {
    executionKey: string;
    searchKey?: string;
    resultCount?: number;
    method?: "app" | "form";
    /** Only matched to the configured approved vocabulary; never sent verbatim. */
    keyword?: string;
  }): boolean;
  observeYouTubePlayer?: ObservePlayer;
  observeVimeoPlayer?: ObservePlayer;
  flush(): void;
  setMode(mode: TrackerMode): void;
  getMode(): TrackerMode;
}

export type InsightFlareClient = InsightFlareV6Client | InsightFlareV7Client;
