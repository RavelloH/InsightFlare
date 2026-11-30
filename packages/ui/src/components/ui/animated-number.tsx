import { type CSSProperties, useSyncExternalStore } from "react";

import { AnimatedNumberClient } from "./animated-number-client";

export interface AnimatedNumberProps {
  value: number;
  continuous?: boolean;
  locales?: string;
  format?: Omit<Intl.NumberFormatOptions, "notation"> & {
    notation?: "compact" | "standard";
  };
  prefix?: string;
  suffix?: string;
  className?: string;
  style?: CSSProperties;
}

function StaticNumber({
  value,
  className,
  style,
  locales,
  format,
  prefix,
  suffix,
}: AnimatedNumberProps) {
  return (
    <span className={className} style={style}>
      {prefix}
      {locales || format
        ? new Intl.NumberFormat(locales, format).format(value)
        : value}
      {suffix}
    </span>
  );
}

// NumberFlow registers its typed CSS properties at module evaluation. Load it
// with the route, before large deferred tables mount, rather than after a
// realtime value first arrives. Keep the initial hydration markup identical.
const subscribe = () => () => {};
const clientSnapshot = () => true;
const serverSnapshot = () => false;

export function AnimatedNumber(props: AnimatedNumberProps) {
  const hydrated = useSyncExternalStore(
    subscribe,
    clientSnapshot,
    serverSnapshot,
  );
  return hydrated ? (
    <AnimatedNumberClient {...props} />
  ) : (
    <StaticNumber {...props} />
  );
}
