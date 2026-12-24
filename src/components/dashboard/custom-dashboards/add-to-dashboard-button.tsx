import { type ComponentProps, lazy, Suspense, useState } from "react";
import { Button } from "@insightflare/ui/button";
import { Spinner } from "@insightflare/ui/spinner";
import { RiDashboardLine } from "@remixicon/react";

import type { AddToDashboard as AddToDashboardFlow } from "./add-to-dashboard";

// The presets and chart code are only needed once someone asks for them.
const AddToDashboard = lazy(() =>
  import("./add-to-dashboard").then((m) => ({ default: m.AddToDashboard })),
);

export function AddToDashboardButton(
  props: Omit<
    ComponentProps<typeof AddToDashboardFlow>,
    "open" | "onOpenChange"
  >,
) {
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState(false);
  const button = (loading: boolean) => (
    <Button
      type="button"
      variant="outline"
      onClick={() => {
        setAsked(true);
        setOpen(true);
      }}
    >
      {loading ? (
        <Spinner data-icon="inline-start" />
      ) : (
        <RiDashboardLine data-icon="inline-start" />
      )}
      {props.messages.customDashboards.addCard.entry}
    </Button>
  );
  if (!asked) return button(false);
  return (
    <Suspense fallback={button(true)}>
      <AddToDashboard {...props} open={open} onOpenChange={setOpen} />
      {button(false)}
    </Suspense>
  );
}
