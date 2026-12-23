/** Private Canvas transient fact bounds; never read from the public Explore DTO. */
export interface ExploreFactBrush {
  readonly source: "visit" | "event";
  readonly fromMs: number;
  readonly toMs: number;
}

export function validExploreFactBrush(brush: ExploreFactBrush): boolean {
  return (
    (brush.source === "visit" || brush.source === "event") &&
    Number.isSafeInteger(brush.fromMs) &&
    Number.isSafeInteger(brush.toMs) &&
    brush.fromMs >= 0 &&
    brush.toMs > brush.fromMs &&
    brush.toMs <= 8.64e15
  );
}

export function withinExploreFactBrush(
  milliseconds: number,
  brush: ExploreFactBrush | undefined,
): boolean {
  return !brush || (milliseconds >= brush.fromMs && milliseconds < brush.toMs);
}
