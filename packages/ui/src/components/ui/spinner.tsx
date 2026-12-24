import { RiLoaderLine } from "@remixicon/react";

import { cn } from "../../lib/utils";
import { useUiLabels } from "./ui-labels";

export type SpinnerProps = Omit<
  React.ComponentProps<typeof RiLoaderLine>,
  "children"
>;

function Spinner({
  className,
  "aria-label": ariaLabel,
  ...props
}: SpinnerProps) {
  const labels = useUiLabels();

  return (
    <RiLoaderLine
      role="status"
      aria-label={ariaLabel ?? labels.loading}
      className={cn("size-4 animate-spin", className)}
      {...props}
    />
  );
}

export { Spinner };
