import { type ReactNode, useState } from "react";
import { RiCheckLine, RiFileCopyLine } from "@remixicon/react";

import { Button } from "../button";
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerScrollArea,
  DrawerTitle,
} from "../drawer";
import type { TabbedDataTableRowAction } from "../tabbed-table.types";
import { useUiLabels } from "../ui-labels";

interface RowActionsDrawerProps {
  open: boolean;
  title: ReactNode;
  details: readonly { key: string; label: string; value: ReactNode }[];
  actions: readonly TabbedDataTableRowAction[];
  copyText: string;
  onClose: () => void;
}

export function RowActionsDrawer({
  open,
  title,
  details,
  actions,
  copyText,
  onClose,
}: RowActionsDrawerProps) {
  const labels = useUiLabels();
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");

  return (
    <Drawer
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DrawerContent aria-describedby={undefined}>
        <DrawerHeader>
          <DrawerTitle className="min-w-0 break-all">{title}</DrawerTitle>
        </DrawerHeader>
        <DrawerScrollArea contentClassName="px-4 pb-4">
          <dl className="mb-4 grid gap-1">
            {details.map((detail) => (
              <div key={detail.key} className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{detail.label}</dt>
                <dd className="text-right">{detail.value}</dd>
              </div>
            ))}
          </dl>
          <div className="grid gap-2">
            {actions.map((action) => (
              <Button
                key={action.key}
                variant="outline"
                size="lg"
                className="justify-start"
                onClick={() => {
                  // Run inside the tap, so that opening a window is allowed.
                  action.onSelect();
                  onClose();
                }}
              >
                {action.icon}
                {action.label}
              </Button>
            ))}
            {copyText ? (
              <Button
                variant="outline"
                size="lg"
                className="justify-start"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(copyText);
                    setCopy("copied");
                  } catch {
                    setCopy("failed");
                  }
                }}
              >
                {copy === "copied" ? <RiCheckLine /> : <RiFileCopyLine />}
                {copy === "idle"
                  ? labels.copy
                  : copy === "copied"
                    ? labels.copied
                    : labels.copyFailed}
              </Button>
            ) : null}
          </div>
        </DrawerScrollArea>
      </DrawerContent>
    </Drawer>
  );
}
