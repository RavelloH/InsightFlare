import type * as React from "react";

import { cn } from "../../lib/utils";

function Field({
  className,
  orientation = "vertical",
  ...props
}: React.ComponentProps<"div"> & {
  orientation?: "vertical" | "horizontal";
}) {
  return (
    <div
      data-slot="field"
      data-orientation={orientation}
      className={cn(
        "grid gap-1.5",
        // Next to a taller field, the label and the control stay at the top.
        orientation === "vertical" && "content-start",
        orientation === "horizontal" &&
          "grid-cols-[1fr_auto] items-start gap-3 border border-border p-3 transition-colors",
        className,
      )}
      {...props}
    />
  );
}

function FieldLabel({ className, ...props }: React.ComponentProps<"label">) {
  return (
    <label
      data-slot="field-label"
      className={cn(
        "block text-xs font-medium leading-none select-none has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

function FieldContent({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="field-content"
      className={cn("grid gap-1 text-left", className)}
      {...props}
    />
  );
}

function FieldTitle({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="field-title"
      className={cn("text-xs font-medium", className)}
      {...props}
    />
  );
}

function FieldDescription({ className, ...props }: React.ComponentProps<"p">) {
  return (
    <p
      data-slot="field-description"
      className={cn("text-xs text-muted-foreground", className)}
      {...props}
    />
  );
}

export { Field, FieldContent, FieldDescription, FieldLabel, FieldTitle };

export type FieldProps = React.ComponentPropsWithRef<typeof Field>;
export type FieldContentProps = React.ComponentPropsWithRef<
  typeof FieldContent
>;
export type FieldDescriptionProps = React.ComponentPropsWithRef<
  typeof FieldDescription
>;
export type FieldLabelProps = React.ComponentPropsWithRef<typeof FieldLabel>;
export type FieldTitleProps = React.ComponentPropsWithRef<typeof FieldTitle>;
