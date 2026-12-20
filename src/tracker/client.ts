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
  /** Explicit, optional observation at an application-owned tool handler boundary. */
  beginWebMcpCall?(
    toolKey: string,
  ):
    | ((
        outcome: "success" | "failure" | "cancelled" | "unknown",
        errorCode?:
          "validation" | "permission" | "timeout" | "execution" | "unknown",
      ) => boolean)
    | undefined;
  beginFormAttempt?(
    form: HTMLFormElement,
    nativeEvent?: Event,
  ): FormAttemptResult | undefined;
  beginCopy?(
    element: Element,
  ): ((outcome: "intent" | "confirmed") => boolean) | undefined;
  flush(): void;
  setMode(mode: TrackerMode): void;
  getMode(): TrackerMode;
}

export type InsightFlareClient = InsightFlareV6Client | InsightFlareV7Client;
