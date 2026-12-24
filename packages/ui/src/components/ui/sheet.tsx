import * as React from "react";
import { RiCloseLine } from "@remixicon/react";
import { Dialog as SheetPrimitive } from "radix-ui";

import { cn } from "../../lib/utils";
import { OverlayFrame } from "./layer/layer-manager";
import { LayerPortal } from "./layer/layer-portal";
import { AppOverlay } from "./app-overlay";
import { Button } from "./button";
import { useUiLabels } from "./ui-labels";

const SheetOpenContext = React.createContext(false);

function Sheet({
  defaultOpen = false,
  open,
  onOpenChange,
  ...rootProps
}: React.ComponentProps<typeof SheetPrimitive.Root>) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const isControlled = open !== undefined;
  const currentOpen = isControlled ? open : uncontrolledOpen;
  const handleOpenChange = React.useCallback(
    (nextOpen: boolean) => {
      if (!isControlled) setUncontrolledOpen(nextOpen);
      onOpenChange?.(nextOpen);
    },
    [isControlled, onOpenChange],
  );

  return (
    <SheetOpenContext.Provider value={currentOpen}>
      <SheetPrimitive.Root
        data-slot="sheet"
        {...rootProps}
        open={currentOpen}
        onOpenChange={handleOpenChange}
      />
    </SheetOpenContext.Provider>
  );
}

function SheetTrigger({
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Trigger>) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />;
}

function SheetClose({
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Close>) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />;
}

function SheetPortal({ children }: { children: React.ReactNode }) {
  const open = React.useContext(SheetOpenContext);
  return (
    <OverlayFrame kind="sheet" open={open}>
      {children}
    </OverlayFrame>
  );
}

function SheetOverlay({
  className,
  ...props
}: React.ComponentPropsWithoutRef<"div">) {
  const open = React.useContext(SheetOpenContext);

  return (
    <AppOverlay
      data-slot="sheet-overlay"
      className={cn("text-xs/relaxed", className)}
      layerId="sheet-overlay"
      open={open}
      {...props}
    />
  );
}

function SheetContent({
  className,
  children,
  side = "right",
  showCloseButton = true,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Content> & {
  side?: "top" | "right" | "bottom" | "left";
  showCloseButton?: boolean;
}) {
  const labels = useUiLabels();

  return (
    <SheetPortal>
      <LayerPortal slot="backdrop">
        <SheetOverlay />
      </LayerPortal>
      <LayerPortal slot="surface">
        <SheetPrimitive.Content
          data-slot="sheet-content"
          data-side={side}
          className={cn(
            "pointer-events-auto fixed flex flex-col bg-background bg-clip-padding text-xs/relaxed shadow-lg transition duration-200 ease-in-out data-[side=bottom]:inset-x-0 data-[side=bottom]:bottom-0 data-[side=bottom]:h-auto data-[side=bottom]:border-t data-[side=left]:inset-y-0 data-[side=left]:left-0 data-[side=left]:h-full data-[side=left]:w-3/4 data-[side=left]:border-r data-[side=right]:inset-y-0 data-[side=right]:right-0 data-[side=right]:h-full data-[side=right]:w-3/4 data-[side=right]:border-l data-[side=top]:inset-x-0 data-[side=top]:top-0 data-[side=top]:h-auto data-[side=top]:border-b data-[side=left]:sm:max-w-sm data-[side=right]:sm:max-w-sm data-open:animate-in data-open:fade-in-0 data-[side=bottom]:data-open:slide-in-from-bottom-10 data-[side=left]:data-open:slide-in-from-left-10 data-[side=right]:data-open:slide-in-from-right-10 data-[side=top]:data-open:slide-in-from-top-10 data-closed:animate-out data-closed:fade-out-0 data-[side=bottom]:data-closed:slide-out-to-bottom-10 data-[side=left]:data-closed:slide-out-to-left-10 data-[side=right]:data-closed:slide-out-to-right-10 data-[side=top]:data-closed:slide-out-to-top-10",
            className,
          )}
          {...props}
        >
          {children}
          {showCloseButton && (
            <SheetPrimitive.Close data-slot="sheet-close" asChild>
              <Button
                variant="ghost"
                className="absolute top-3 right-3"
                size="icon-sm"
              >
                <RiCloseLine />
                <span className="sr-only">{labels.close}</span>
              </Button>
            </SheetPrimitive.Close>
          )}
        </SheetPrimitive.Content>
      </LayerPortal>
    </SheetPortal>
  );
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      className={cn("flex flex-col gap-0.5 p-4", className)}
      {...props}
    />
  );
}

function SheetFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn("mt-auto flex flex-col gap-2 p-4", className)}
      {...props}
    />
  );
}

function SheetTitle({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Title>) {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn("text-sm font-medium text-foreground", className)}
      {...props}
    />
  );
}

function SheetDescription({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Description>) {
  return (
    <SheetPrimitive.Description
      data-slot="sheet-description"
      className={cn("text-xs/relaxed text-muted-foreground", className)}
      {...props}
    />
  );
}

export {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
};

export type SheetProps = React.ComponentPropsWithRef<typeof Sheet>;
export type SheetCloseProps = React.ComponentPropsWithRef<typeof SheetClose>;
export type SheetContentProps = React.ComponentPropsWithRef<
  typeof SheetContent
>;
export type SheetDescriptionProps = React.ComponentPropsWithRef<
  typeof SheetDescription
>;
export type SheetFooterProps = React.ComponentPropsWithRef<typeof SheetFooter>;
export type SheetHeaderProps = React.ComponentPropsWithRef<typeof SheetHeader>;
export type SheetTitleProps = React.ComponentPropsWithRef<typeof SheetTitle>;
export type SheetTriggerProps = React.ComponentPropsWithRef<
  typeof SheetTrigger
>;
