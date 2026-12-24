import type * as React from "react";
import { RiArrowRightSLine, RiMoreLine } from "@remixicon/react";
import { Slot } from "radix-ui";

import { cn } from "../../lib/utils";
import { useUiLabels } from "./ui-labels";

function Breadcrumb({
  className,
  "aria-label": ariaLabel,
  ...props
}: React.ComponentProps<"nav">) {
  const labels = useUiLabels();

  return (
    <nav
      aria-label={ariaLabel ?? labels.breadcrumb}
      data-slot="breadcrumb"
      className={cn(className)}
      {...props}
    />
  );
}

function BreadcrumbList({ className, ...props }: React.ComponentProps<"ol">) {
  return (
    <ol
      data-slot="breadcrumb-list"
      className={cn(
        "flex flex-wrap items-center gap-1.5 text-xs wrap-break-word text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

function BreadcrumbItem({ className, ...props }: React.ComponentProps<"li">) {
  return (
    <li
      data-slot="breadcrumb-item"
      className={cn("inline-flex items-center gap-1", className)}
      {...props}
    />
  );
}

function BreadcrumbLink({
  asChild,
  className,
  ...props
}: React.ComponentProps<"a"> & {
  asChild?: boolean;
}) {
  const Comp = asChild ? Slot.Root : "a";

  return (
    <Comp
      data-slot="breadcrumb-link"
      className={cn("transition-colors hover:text-foreground", className)}
      {...props}
    />
  );
}

function BreadcrumbPage({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="breadcrumb-page"
      role="link"
      aria-disabled="true"
      aria-current="page"
      className={cn("font-normal text-foreground", className)}
      {...props}
    />
  );
}

function BreadcrumbSeparator({
  children,
  className,
  ...props
}: React.ComponentProps<"li">) {
  return (
    <li
      data-slot="breadcrumb-separator"
      role="presentation"
      aria-hidden="true"
      className={cn("[&>svg]:size-3.5", className)}
      {...props}
    >
      {children ?? <RiArrowRightSLine />}
    </li>
  );
}

function BreadcrumbEllipsis({
  className,
  ...props
}: React.ComponentProps<"span">) {
  const labels = useUiLabels();

  return (
    <span
      data-slot="breadcrumb-ellipsis"
      role="presentation"
      aria-hidden="true"
      className={cn(
        "flex size-5 items-center justify-center [&>svg]:size-4",
        className,
      )}
      {...props}
    >
      <RiMoreLine />
      <span className="sr-only">{labels.more}</span>
    </span>
  );
}

export {
  Breadcrumb,
  BreadcrumbEllipsis,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
};

export type BreadcrumbProps = React.ComponentPropsWithRef<typeof Breadcrumb>;
export type BreadcrumbEllipsisProps = React.ComponentPropsWithRef<
  typeof BreadcrumbEllipsis
>;
export type BreadcrumbItemProps = React.ComponentPropsWithRef<
  typeof BreadcrumbItem
>;
export type BreadcrumbLinkProps = React.ComponentPropsWithRef<
  typeof BreadcrumbLink
>;
export type BreadcrumbListProps = React.ComponentPropsWithRef<
  typeof BreadcrumbList
>;
export type BreadcrumbPageProps = React.ComponentPropsWithRef<
  typeof BreadcrumbPage
>;
export type BreadcrumbSeparatorProps = React.ComponentPropsWithRef<
  typeof BreadcrumbSeparator
>;
