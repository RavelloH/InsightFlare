import { createContext, type ReactNode, useContext, useState } from "react";
import { createPortal } from "react-dom";

const PageFooterContext = createContext<HTMLElement | null>(null);

/** Gives a page a place over the bottom edge of the main area. */
export function PageFooterProvider({ children }: { children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return (
    <PageFooterContext value={slot}>
      {children}
      <div
        ref={setSlot}
        data-page-footer
        className="pointer-events-none absolute inset-x-0 bottom-0 z-20"
      />
    </PageFooterContext>
  );
}

/** Stays in view while the page scrolls or changes underneath. */
export function PageFooter({ children }: { children: ReactNode }) {
  const slot = useContext(PageFooterContext);
  return slot && createPortal(children, slot);
}
