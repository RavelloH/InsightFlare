import { memo, type ReactNode } from "react";
import { Spinner } from "@insightflare/ui/spinner";
import { createIsomorphicFn } from "@tanstack/react-start";

import dynamic from "@/lib/dynamic";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import type {
  GeoPointsMapCountryCount,
  GeoPointsMapPoint,
} from "./geo-points-map-3d";
import type { GeoPointsMapCountryMeasure } from "./geo-points-map-flat";
import { useInViewOnce } from "./lazy-geo-location-label";
interface GeoPointsMapIslandProps {
  locale: Locale;
  messages: AppMessages;
  points: GeoPointsMapPoint[];
  countryCounts?: GeoPointsMapCountryCount[];
  countryMeasures?: GeoPointsMapCountryMeasure[];
  countryMeasureLabel?: string;
  loading?: boolean;
  emptyLabel?: string;
  heightClassName?: string;
  initialZoom?: number;
  countryHoverEnabled?: boolean;
  pointColor?: [number, number, number];
  bordered?: boolean;
  reuseMaps?: boolean;
  projectionMode?: "mercator" | "globe";
  autoRotate?: boolean;
  /** Globe only: start (and minimum) zoom, e.g. to fit a small card. */
  globeZoom?: number;
  selectedCountryCode?: string | null;
  onCountrySelect?: (countryCode: string | null) => void;
  collapseOverlappingPointColors?: boolean;
  pointCrossfadeEnabled?: boolean;
  /** Keep the map module and renderer out of the initial mount until visible in the viewport. */
  deferUntilVisible?: boolean;
}
const DEFAULT_MAP_HEIGHT_CLASS = "h-[460px]";
function GeoPointsMapFallback() {
  return (
    <div className="flex h-full w-full items-center justify-center overflow-hidden border border-border/70 bg-muted/20">
      <Spinner className="size-6" />
    </div>
  );
}
function DeferredGeoPointsMap({
  className,
  children,
}: {
  className: string;
  children: ReactNode;
}) {
  const { ref, isInView } = useInViewOnce<HTMLDivElement>();
  return (
    <div
      ref={ref}
      className={className}
      data-geo-map-deferred={isInView ? undefined : ""}
    >
      {isInView ? children : <GeoPointsMapFallback />}
    </div>
  );
}

type FlatGeoPointsMapProps = Omit<
  GeoPointsMapIslandProps,
  | "projectionMode"
  | "deferUntilVisible"
  | "autoRotate"
  | "collapseOverlappingPointColors"
  | "pointCrossfadeEnabled"
>;
type GeoPointsMap3DProps = Omit<
  GeoPointsMapIslandProps,
  | "projectionMode"
  | "initialZoom"
  | "reuseMaps"
  | "deferUntilVisible"
  | "countryMeasures"
  | "countryMeasureLabel"
>;
const FlatGeoPointsMapClient = createIsomorphicFn()
  .server(() => GeoPointsMapFallback)
  .client(() =>
    dynamic<FlatGeoPointsMapProps>(
      () =>
        import("@/components/dashboard/geo/geo-points-map-flat").then(
          (module) => module.FlatGeoPointsMap,
        ),
      {
        ssr: false,
        loading: GeoPointsMapFallback,
      },
    ),
  )();
const GeoPointsMap3DClient = createIsomorphicFn()
  .server(() => GeoPointsMapFallback)
  .client(() =>
    dynamic<GeoPointsMap3DProps>(
      () =>
        import("@/components/dashboard/geo/geo-points-map-3d").then(
          (module) => module.GeoPointsMap3D,
        ),
      {
        ssr: false,
        loading: GeoPointsMapFallback,
      },
    ),
  )();
export type {
  GeoPointsMapCountryCount,
  GeoPointsMapCountryMeasure,
  GeoPointsMapPoint,
};
export const GeoPointsMapIsland = memo(function GeoPointsMapIsland({
  heightClassName,
  initialZoom,
  projectionMode = "mercator",
  autoRotate,
  reuseMaps,
  collapseOverlappingPointColors,
  pointCrossfadeEnabled,
  deferUntilVisible = false,
  countryMeasures,
  countryMeasureLabel,
  ...props
}: GeoPointsMapIslandProps) {
  const isGlobe = projectionMode === "globe";

  const className = `${heightClassName ?? DEFAULT_MAP_HEIGHT_CLASS} w-full`;
  const content = isGlobe ? (
    <GeoPointsMap3DClient
      {...props}
      autoRotate={autoRotate}
      collapseOverlappingPointColors={collapseOverlappingPointColors}
      pointCrossfadeEnabled={pointCrossfadeEnabled}
      heightClassName="h-full"
    />
  ) : (
    <FlatGeoPointsMapClient
      {...props}
      countryMeasures={countryMeasures}
      countryMeasureLabel={countryMeasureLabel}
      heightClassName="h-full"
      initialZoom={initialZoom}
      reuseMaps={reuseMaps}
    />
  );

  return deferUntilVisible ? (
    <DeferredGeoPointsMap className={className}>{content}</DeferredGeoPointsMap>
  ) : (
    <div className={className}>{content}</div>
  );
});
