const MIN_HEIGHT = 260;
/** Of the header above the panel, and of its distance from the bottom. */
const RESERVED = 112;

/** Null for all the height there is, which then follows the window. */
export function clampPanelHeight(
  height: number,
  windowHeight: number,
): number | null {
  const most = windowHeight - RESERVED;
  return height >= most ? null : Math.max(Math.min(MIN_HEIGHT, most), height);
}
