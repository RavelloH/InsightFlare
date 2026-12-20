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

/** A true track/trackOnce result means local admission, not server acceptance. */
export interface InsightFlareV7Client extends Omit<
  InsightFlareV6Client,
  "version" | "track" | "trackOnce"
> {
  readonly version: "7";
  track(eventName: string, eventData?: unknown): boolean;
  trackOnce(eventName: string, eventData?: unknown): boolean;
  page(): void;
  /** Available only when the site ships 404 observations. Reports the current allowlisted route. */
  reportNotFound?(): boolean;
  flush(): void;
  setMode(mode: TrackerMode): void;
  getMode(): TrackerMode;
}

export type InsightFlareClient = InsightFlareV6Client | InsightFlareV7Client;
