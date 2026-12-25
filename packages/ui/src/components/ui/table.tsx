import type * as React from "react";

import { cn } from "../../lib/utils";
import { OverlayScrollbar } from "./overlay-scrollbar";

function Table({
  className,
  containerProps,
  ...props
}: React.ComponentProps<"table"> & {
  /** To also scroll vertically within a limited height. */
  containerProps?: {
    axis?: "horizontal" | "both";
    viewportClassName?: string;
  };
}) {
  return (
    <OverlayScrollbar
      data-slot="table-container"
      className="relative w-full"
      maskClassName="from-card via-card/80 to-transparent"
      showEdgeMasks
      {...containerProps}
    >
      <table
        data-slot="table"
        className={cn("w-full caption-bottom text-xs", className)}
        {...props}
      />
    </OverlayScrollbar>
  );
}

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
  return (
    <thead
      data-slot="table-header"
      className={cn("[&_tr]:border-b", className)}
      {...props}
    />
  );
}

function TableBody({ className, ...props }: React.ComponentProps<"tbody">) {
  return (
    <tbody
      data-slot="table-body"
      className={cn("[&_tr:last-child]:border-0", className)}
      {...props}
    />
  );
}

function TableFooter({ className, ...props }: React.ComponentProps<"tfoot">) {
  return (
    <tfoot
      data-slot="table-footer"
      className={cn(
        "border-t bg-muted/50 font-medium [&>tr]:last:border-b-0",
        className,
      )}
      {...props}
    />
  );
}

function TableRow({ className, ...props }: React.ComponentProps<"tr">) {
  return (
    <tr
      data-slot="table-row"
      className={cn(
        "border-b transition-colors hover:bg-muted/50 data-[state=selected]:bg-muted",
        className,
      )}
      {...props}
    />
  );
}

function TableHead({ className, ...props }: React.ComponentProps<"th">) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        "h-10 px-2 text-left align-middle font-medium whitespace-nowrap text-foreground [&:has([role=checkbox])]:pr-0",
        className,
      )}
      {...props}
    />
  );
}

function TableCell({
  className,
  adjustCheckboxPadding = true,
  ...props
}: React.ComponentProps<"td"> & {
  /** Disable the descendant checkbox selector when the cell cannot contain one. */
  adjustCheckboxPadding?: boolean;
}) {
  return (
    <td
      data-slot="table-cell"
      className={cn(
        "p-2 align-middle whitespace-nowrap",
        adjustCheckboxPadding && "[&:has([role=checkbox])]:pr-0",
        className,
      )}
      {...props}
    />
  );
}

function TableCaption({
  className,
  ...props
}: React.ComponentProps<"caption">) {
  return (
    <caption
      data-slot="table-caption"
      className={cn("mt-4 text-xs text-muted-foreground", className)}
      {...props}
    />
  );
}

export {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
};

export type TableProps = React.ComponentPropsWithRef<typeof Table>;
export type TableBodyProps = React.ComponentPropsWithRef<typeof TableBody>;
export type TableCaptionProps = React.ComponentPropsWithRef<
  typeof TableCaption
>;
export type TableCellProps = React.ComponentPropsWithRef<typeof TableCell>;
export type TableFooterProps = React.ComponentPropsWithRef<typeof TableFooter>;
export type TableHeadProps = React.ComponentPropsWithRef<typeof TableHead>;
export type TableHeaderProps = React.ComponentPropsWithRef<typeof TableHeader>;
export type TableRowProps = React.ComponentPropsWithRef<typeof TableRow>;
