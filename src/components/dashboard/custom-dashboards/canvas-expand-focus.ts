export interface CanvasExpandTrigger {
  readonly button: HTMLButtonElement;
  readonly dashboardId: string;
  readonly cardId: string;
  readonly pathname: string | undefined;
}

export function rememberCanvasExpand(
  button: HTMLButtonElement,
  dashboardId: string,
  cardId: string,
): CanvasExpandTrigger {
  return {
    button,
    dashboardId,
    cardId,
    pathname: button.ownerDocument.defaultView?.location.pathname,
  };
}

/** A revision refresh can replace the trigger before Radix closes its scope. */
export function restoreCanvasExpand(
  trigger: CanvasExpandTrigger,
  closingScope: Node | null,
  defer?: (callback: () => void) => void,
) {
  const { button, dashboardId, cardId, pathname } = trigger;
  const doc = button.ownerDocument;
  const view = doc.defaultView;
  const stillInPlace = () => {
    if (view?.location.pathname !== pathname) return false;
    const active = doc.activeElement;
    return (
      !active ||
      active === doc.body ||
      active === doc.documentElement ||
      active === button ||
      Boolean(closingScope?.contains(active))
    );
  };
  const matches = (candidate: HTMLButtonElement) =>
    candidate.isConnected &&
    !candidate.disabled &&
    candidate.getAttribute("aria-disabled") !== "true" &&
    !candidate.closest('[inert], [hidden], [aria-hidden="true"]') &&
    candidate.dataset.canvasExpandDashboard === dashboardId &&
    candidate.dataset.canvasExpandCard === cardId;
  const restore = () => {
    if (!stillInPlace()) return;
    const candidate = matches(button)
      ? button
      : Array.from(
          doc.querySelectorAll<HTMLButtonElement>(
            "button[data-canvas-expand-dashboard][data-canvas-expand-card]",
          ),
        ).find(matches);
    candidate?.focus({ preventScroll: true });
    return candidate && doc.activeElement === candidate;
  };
  if (!stillInPlace() || restore()) return;
  const schedule =
    defer ?? ((callback: () => void) => view?.requestAnimationFrame(callback));
  schedule(() => {
    restore();
  });
}
