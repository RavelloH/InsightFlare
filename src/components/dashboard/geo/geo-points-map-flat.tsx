import "@/lib/dashboard/maplibre-worker";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Map, { type MapRef, useControl } from "react-map-gl/maplibre";
import { MapView, type MapViewState } from "@deck.gl/core";
import { GeoJsonLayer, ScatterplotLayer } from "@deck.gl/layers";
import { MapboxOverlay, type MapboxOverlayProps } from "@deck.gl/mapbox";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Spinner } from "@insightflare/ui/spinner";
import type { Feature, GeoJSON, Geometry } from "geojson";
import isoCountries from "i18n-iso-countries";
import { animate, AnimatePresence, motion } from "motion/react";

import { useTheme } from "@/components/theme-provider";
import { useIsMobile } from "@/hooks/use-mobile";
import {
  continuousChartSlot,
  QUANTITATIVE_CHART_TOKENS,
  SIGNED_CHART_TOKENS,
} from "@/lib/dashboard/chart-colors";
import { numberFormat } from "@/lib/dashboard/format";
import {
  applyVectorBasemapColorOverrides,
  getVectorBasemapStyleUrl,
} from "@/lib/dashboard/map-basemap";
import { MAP_ACCENT_RGB, resolveMapColor } from "@/lib/dashboard/map-colors";
import { resolveCountryLabel } from "@/lib/i18n/code-labels";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
// Deck.gl only accepts numeric colors. Resolve project CSS tokens in the
// current theme, including accessibility overrides, before supplying RGB.
function canvasTokenRgb(token: string): [number, number, number] | null {
  const color = getComputedStyle(document.documentElement)
    .getPropertyValue(token)
    .trim();
  if (!color || !CSS.supports("color", color)) return null;
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return null;
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  const rgb = context.getImageData(0, 0, 1, 1).data;
  return [rgb[0] ?? 0, rgb[1] ?? 0, rgb[2] ?? 0];
}

export interface GeoPointsMapPoint {
  latitude: number;
  longitude: number;
  country: string;
  pointCount?: number;
}
export interface GeoPointsMapCountryCount {
  country: string;
  views: number;
  sessions: number;
  visitors: number;
}
export interface GeoPointsMapCountryMeasure {
  country: string;
  value: number;
  text: string;
  /** The dashboard header's previous period, shown after the value on hover. */
  reference?: {
    label: string;
    text: string;
    change?: string;
    tone?: "positive" | "negative" | "neutral";
  };
}

interface GeoPointsMapProps {
  countryMeasures?: GeoPointsMapCountryMeasure[];
  countryMeasureLabel?: string;
  locale: Locale;
  messages: AppMessages;
  points: GeoPointsMapPoint[];
  countryCounts?: GeoPointsMapCountryCount[];
  loading?: boolean;
  emptyLabel?: string;
  heightClassName?: string;
  initialZoom?: number;
  countryHoverEnabled?: boolean;
  pointColor?: [number, number, number];
  bordered?: boolean;
  reuseMaps?: boolean;
  selectedCountryCode?: string | null;
  onCountrySelect?: (countryCode: string | null) => void;
}
interface ClusteredGeoPoint {
  id: string;
  latitude: number;
  longitude: number;
  count: number;
}
type EffectiveMapTheme = "light" | "dark";
const DEFAULT_MAP_HEIGHT_CLASS = "h-[460px]";
const MAP_POINT_ALPHA_VISIBLE = 112;
const CLUSTER_RADIUS_PX = 26;
const CLUSTER_ZOOM_STEP = 0.25;
const CLUSTER_CROSSFADE_DURATION_S = 0.22;
const EMPTY_COUNTRY_FEATURES = {
  type: "FeatureCollection",
  features: [],
} as const satisfies GeoJSON;
type CountryFeature = Feature<Geometry, Record<string, unknown>>;
const DEFAULT_VIEW_STATE: MapViewState = {
  longitude: 0,
  latitude: 20,
  zoom: 1,
  minZoom: 0.3,
  maxZoom: 19,
  pitch: 0,
  bearing: 0,
};
function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
function computeInitialViewState(points: GeoPointsMapPoint[]): MapViewState {
  if (points.length === 0) return DEFAULT_VIEW_STATE;

  let minLat = 90;
  let maxLat = -90;
  let minLon = 180;
  let maxLon = -180;

  for (const point of points) {
    minLat = Math.min(minLat, point.latitude);
    maxLat = Math.max(maxLat, point.latitude);
    minLon = Math.min(minLon, point.longitude);
    maxLon = Math.max(maxLon, point.longitude);
  }

  const latSpan = Math.max(0.01, maxLat - minLat);
  const lonSpan = Math.max(0.01, maxLon - minLon);

  if (lonSpan >= 210 || latSpan >= 110) {
    return DEFAULT_VIEW_STATE;
  }

  const centerLat = (minLat + maxLat) / 2;
  const centerLon = (minLon + maxLon) / 2;
  const zoomFromLat = Math.log2(170 / Math.max(4, latSpan));
  const zoomFromLon = Math.log2(360 / Math.max(4, lonSpan));
  const zoom = clamp(Math.min(zoomFromLat, zoomFromLon) + 0.02, 0.95, 6.2);

  return {
    ...DEFAULT_VIEW_STATE,
    latitude: Number.isFinite(centerLat)
      ? centerLat
      : DEFAULT_VIEW_STATE.latitude,
    longitude: Number.isFinite(centerLon)
      ? centerLon
      : DEFAULT_VIEW_STATE.longitude,
    zoom: Number.isFinite(zoom) ? zoom : DEFAULT_VIEW_STATE.zoom,
  };
}
const MAP_VIEWPORT_RENDER_ISOLATION_STYLE = {
  contain: "layout paint",
  transform: "translateZ(0)",
  willChange: "transform",
} as const;
const DeckOverlay = memo(function DeckOverlay(props: MapboxOverlayProps) {
  const overlayRef = useRef<MapboxOverlay | null>(null);
  const mapboxView = useMemo(() => new MapView({ id: "mapbox" }), []);
  const overlayProps = useMemo(
    () => ({ ...props, views: [mapboxView] }) as unknown as MapboxOverlayProps,
    [mapboxView, props],
  );
  const overlay = useControl<MapboxOverlay>(
    () => {
      const nextOverlay = new MapboxOverlay(overlayProps);
      overlayRef.current = nextOverlay;
      return nextOverlay;
    },
    (context) => {
      const overlayInstance = overlayRef.current;
      if (overlayInstance && !context.map.hasControl(overlayInstance)) {
        overlayInstance.onRemove();
      }
      overlayRef.current = null;
    },
  );
  overlay.setProps(overlayProps);
  return null;
});
function resolveCountryFeatureKey(
  feature: CountryFeature | null | undefined,
): string {
  if (!feature) return "";
  if (typeof feature.id === "string" || typeof feature.id === "number") {
    return String(feature.id);
  }

  const props = feature.properties ?? {};
  const fallbackKeys = [
    "ISO_A3",
    "iso_a3",
    "ADM0_A3",
    "adm0_a3",
    "ISO_A2",
    "iso_a2",
    "NAME",
    "name",
    "ADMIN",
    "admin",
  ] as const;

  for (const key of fallbackKeys) {
    const value = props[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }

  return "";
}
function normalizeCountryCode(value: string | null | undefined): string | null {
  const normalized = String(value ?? "")
    .trim()
    .toUpperCase();
  if (!/^[A-Z]{2}$/.test(normalized)) return null;
  return normalized;
}
function resolveCountryCodeFromFeature(
  feature: CountryFeature | null | undefined,
): string | null {
  if (!feature) return null;
  const props = feature.properties ?? {};
  const alpha2Candidates = [
    props.ISO_A2,
    props.iso_a2,
    props.ADM0_A2,
    props.adm0_a2,
    props.WB_A2,
    props.wb_a2,
    props.country,
  ];

  for (const candidate of alpha2Candidates) {
    const code = normalizeCountryCode(String(candidate ?? ""));
    if (code) return code;
  }

  const alpha3Candidates = [
    props.ISO_A3,
    props.iso_a3,
    props.ADM0_A3,
    props.adm0_a3,
    props.WB_A3,
    props.wb_a3,
    props.SOV_A3,
    props.sov_a3,
    props.GU_A3,
    props.gu_a3,
    props.SU_A3,
    props.su_a3,
    props.BRK_A3,
    props.brk_a3,
    typeof feature.id === "string" ? feature.id : null,
    resolveCountryFeatureKey(feature),
  ];

  for (const candidate of alpha3Candidates) {
    const normalizedAlpha3 = String(candidate ?? "")
      .trim()
      .toUpperCase();
    if (!/^[A-Z]{3}$/.test(normalizedAlpha3)) continue;
    const alpha2 = isoCountries.alpha3ToAlpha2(normalizedAlpha3);
    const code = normalizeCountryCode(alpha2 ?? "");
    if (code) return code;
  }

  const nameCandidates = [
    props.name,
    props.NAME,
    props.NAME_LONG,
    props.ADMIN,
    props.admin,
    props.FORMAL_EN,
    resolveCountryDisplayNameFromFeature(feature),
  ];
  for (const candidate of nameCandidates) {
    const normalizedName = String(candidate ?? "").trim();
    if (!normalizedName) continue;
    const alpha2 = isoCountries.getAlpha2Code(normalizedName, "en");
    const code = normalizeCountryCode(alpha2 ?? "");
    if (code) return code;
  }

  return null;
}
function resolveCountryDisplayNameFromFeature(
  feature: CountryFeature | null | undefined,
): string {
  if (!feature) return "";
  const props = feature.properties ?? {};
  const nameCandidates = [props.name, props.NAME, props.admin, props.ADMIN];
  for (const candidate of nameCandidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return "";
}
function withAlpha(
  rgb: [number, number, number],
  alpha: number,
): [number, number, number, number] {
  return [rgb[0], rgb[1], rgb[2], alpha];
}
function projectLongitudeToWorldX(longitude: number, zoom: number): number {
  const scale = 256 * 2 ** zoom;
  return ((longitude + 180) / 360) * scale;
}
function projectLatitudeToWorldY(latitude: number, zoom: number): number {
  const lat = Math.max(-85, Math.min(85, latitude));
  const rad = (lat * Math.PI) / 180;
  const scale = 256 * 2 ** zoom;
  return (
    (0.5 -
      Math.log((1 + Math.sin(rad)) / (1 - Math.sin(rad))) / (4 * Math.PI)) *
    scale
  );
}
function clusterGeoPoints(
  points: GeoPointsMapPoint[],
  zoom: number,
): ClusteredGeoPoint[] {
  if (points.length === 0) return [];

  const buckets = new globalThis.Map<
    string,
    { count: number; sumLatitude: number; sumLongitude: number }
  >();

  for (const point of points) {
    const x = projectLongitudeToWorldX(point.longitude, zoom);
    const y = projectLatitudeToWorldY(point.latitude, zoom);
    const cellX = Math.floor(x / CLUSTER_RADIUS_PX);
    const cellY = Math.floor(y / CLUSTER_RADIUS_PX);
    const key = `${cellX}:${cellY}`;

    const bucket = buckets.get(key) ?? {
      count: 0,
      sumLatitude: 0,
      sumLongitude: 0,
    };
    // Use pointCount if available, otherwise count as 1
    const pointWeight = point.pointCount ?? 1;
    bucket.count += pointWeight;
    bucket.sumLatitude += point.latitude * pointWeight;
    bucket.sumLongitude += point.longitude * pointWeight;
    buckets.set(key, bucket);
  }

  const clusters: ClusteredGeoPoint[] = [];
  for (const [id, bucket] of buckets.entries()) {
    clusters.push({
      id,
      latitude: bucket.sumLatitude / bucket.count,
      longitude: bucket.sumLongitude / bucket.count,
      count: bucket.count,
    });
  }
  clusters.sort((a, b) => a.id.localeCompare(b.id));
  return clusters;
}
function normalizeClusterZoom(zoom: number): number {
  const safeZoom = Number.isFinite(zoom) ? zoom : DEFAULT_VIEW_STATE.zoom;
  const snapped = Math.round(safeZoom / CLUSTER_ZOOM_STEP) * CLUSTER_ZOOM_STEP;
  return clamp(
    snapped,
    DEFAULT_VIEW_STATE.minZoom ?? 0,
    DEFAULT_VIEW_STATE.maxZoom ?? 22,
  );
}
function computeClusterPointRadius(count: number, zoom: number): number {
  const safeCount = Number.isFinite(count) ? Math.max(1, count) : 1;
  const safeZoom = normalizeClusterZoom(zoom);
  const baseRadius = 2.8 + Math.log2(safeCount + 1) * 2.15;
  const zoomScale = clamp(0.62 + safeZoom * 0.18, 0.74, 1.28);
  return clamp(baseRadius * zoomScale, 2.2, 32);
}
export function FlatGeoPointsMap({
  locale,
  messages,
  points,
  countryCounts = [],
  countryMeasures,
  countryMeasureLabel,
  loading = false,
  emptyLabel,
  heightClassName = DEFAULT_MAP_HEIGHT_CLASS,
  initialZoom,
  countryHoverEnabled = true,
  pointColor: requestedPointColor = MAP_ACCENT_RGB,
  bordered = true,
  reuseMaps = false,
  selectedCountryCode,
  onCountrySelect,
}: GeoPointsMapProps) {
  const { resolvedTheme, colorVisionPreference, resolvedContrast } = useTheme();
  const pointColor = resolveMapColor(
    requestedPointColor,
    colorVisionPreference,
  );
  const mapAccent = resolveMapColor(MAP_ACCENT_RGB, colorVisionPreference);
  const [measurePalette, setMeasurePalette] = useState<{
    sequential: Array<[number, number, number] | null>;
    positive: [number, number, number] | null;
    negative: [number, number, number] | null;
  }>();
  const quantitative = countryMeasures !== undefined;
  useEffect(() => {
    if (!quantitative) return;
    // The theme provider writes document attributes in its own effect.
    const frame = requestAnimationFrame(() => {
      setMeasurePalette({
        sequential: QUANTITATIVE_CHART_TOKENS.map(canvasTokenRgb),
        positive: canvasTokenRgb(SIGNED_CHART_TOKENS.positive),
        negative: canvasTokenRgb(SIGNED_CHART_TOKENS.negative),
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [quantitative, resolvedTheme, colorVisionPreference, resolvedContrast]);
  const hasNegativeMeasure = countryMeasures?.some(({ value }) => value < 0);
  const isMobile = useIsMobile();
  const [mounted, setMounted] = useState(false);
  const [countryGeoJson, setCountryGeoJson] = useState<GeoJSON | null>(null);
  const [hoveredCountryKey, setHoveredCountryKey] = useState<string | null>(
    null,
  );
  const [hoveredCountryCode, setHoveredCountryCode] = useState<string | null>(
    null,
  );
  const [hoveredCountryName, setHoveredCountryName] = useState("");
  const [currentZoom, setCurrentZoom] = useState(
    normalizeClusterZoom(DEFAULT_VIEW_STATE.zoom),
  );
  const hasClusterCrossfadeInitialized = useRef(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    let active = true;

    fetch("/api/public/resources/world-countries", { cache: "force-cache" })
      .then((response) => (response.ok ? response.json() : null))
      .then((payload) => {
        if (!active) return;
        const isFeatureCollection =
          payload &&
          typeof payload === "object" &&
          "type" in payload &&
          (payload as { type?: unknown }).type === "FeatureCollection";
        setCountryGeoJson(isFeatureCollection ? (payload as GeoJSON) : null);
      })
      .catch(() => {
        if (!active) return;
        setCountryGeoJson(null);
      });

    return () => {
      active = false;
    };
  }, []);

  const normalizedPoints = useMemo<GeoPointsMapPoint[]>(
    () =>
      points.filter(
        (item) =>
          Number.isFinite(item.latitude) &&
          Number.isFinite(item.longitude) &&
          Math.abs(item.latitude) <= 90 &&
          Math.abs(item.longitude) <= 180,
      ),
    [points],
  );

  const countryCountMap = useMemo(() => {
    const map = new globalThis.Map<string, GeoPointsMapCountryCount>();
    for (const row of countryCounts) {
      const code = normalizeCountryCode(row.country);
      if (!code) continue;
      map.set(code, {
        country: code,
        views: Number(row.views ?? 0),
        sessions: Number(row.sessions ?? 0),
        visitors: Number(row.visitors ?? 0),
      });
    }
    return map;
  }, [countryCounts]);
  const countryMeasureMap = useMemo(() => {
    const map = new globalThis.Map<string, GeoPointsMapCountryMeasure>();
    for (const record of countryMeasures ?? []) {
      const code = normalizeCountryCode(record.country);
      if (code && Number.isFinite(record.value)) map.set(code, record);
    }
    return map;
  }, [countryMeasures]);
  const maxMagnitude = Math.max(
    0,
    ...[...countryMeasureMap.values()].map(({ value }) => Math.abs(value)),
  );

  const initialViewState = useMemo(
    () => computeInitialViewState(normalizedPoints),
    [normalizedPoints],
  );
  const mobileMinZoom =
    initialViewState.minZoom ?? DEFAULT_VIEW_STATE.minZoom ?? 0;
  const requestedInitialZoom =
    typeof initialZoom === "number" && Number.isFinite(initialZoom)
      ? clamp(
          initialZoom,
          initialViewState.minZoom ?? DEFAULT_VIEW_STATE.minZoom ?? 0,
          initialViewState.maxZoom ?? DEFAULT_VIEW_STATE.maxZoom ?? 19,
        )
      : null;
  const mapInitialViewState = useMemo(() => {
    if (requestedInitialZoom !== null) {
      return {
        ...initialViewState,
        zoom: requestedInitialZoom,
      };
    }
    if (isMobile) {
      return {
        ...initialViewState,
        zoom: mobileMinZoom,
      };
    }
    return initialViewState;
  }, [initialViewState, isMobile, mobileMinZoom, requestedInitialZoom]);

  useEffect(() => {
    setCurrentZoom(
      normalizeClusterZoom(mapInitialViewState.zoom ?? DEFAULT_VIEW_STATE.zoom),
    );
  }, [mapInitialViewState.zoom]);

  const clusteredPoints = useMemo(
    () => clusterGeoPoints(normalizedPoints, currentZoom),
    [currentZoom, normalizedPoints],
  );
  const [incomingClusters, setIncomingClusters] = useState<ClusteredGeoPoint[]>(
    () => clusteredPoints,
  );
  const [outgoingClusters, setOutgoingClusters] = useState<ClusteredGeoPoint[]>(
    [],
  );
  const [clusterFadeProgress, setClusterFadeProgress] = useState(1);
  const incomingClustersRef = useRef<ClusteredGeoPoint[]>(clusteredPoints);
  const mapRef = useRef<MapRef | null>(null);

  useEffect(() => {
    if (!hasClusterCrossfadeInitialized.current) {
      hasClusterCrossfadeInitialized.current = true;
      incomingClustersRef.current = clusteredPoints;
      setIncomingClusters(clusteredPoints);
      setOutgoingClusters([]);
      setClusterFadeProgress(1);
      return;
    }

    const previousIncoming = incomingClustersRef.current;
    incomingClustersRef.current = clusteredPoints;

    setOutgoingClusters(previousIncoming);
    setIncomingClusters(clusteredPoints);
    setClusterFadeProgress(0);

    const controls = animate(0, 1, {
      duration: CLUSTER_CROSSFADE_DURATION_S,
      ease: "easeInOut",
      onUpdate: (value) => {
        setClusterFadeProgress(value);
      },
      onComplete: () => {
        setOutgoingClusters([]);
      },
    });

    return () => {
      controls.stop();
    };
  }, [clusteredPoints]);

  const incomingAlpha = Math.round(
    MAP_POINT_ALPHA_VISIBLE * clusterFadeProgress,
  );
  const outgoingAlpha = Math.round(
    MAP_POINT_ALPHA_VISIBLE * (1 - clusterFadeProgress),
  );

  const effectiveMapTheme: EffectiveMapTheme =
    mounted && resolvedTheme === "dark" ? "dark" : "light";
  const mapStyle = useMemo(
    () => getVectorBasemapStyleUrl(effectiveMapTheme, locale),
    [effectiveMapTheme, locale],
  );
  const normalizedSelectedCountryCode = useMemo(
    () => normalizeCountryCode(selectedCountryCode),
    [selectedCountryCode],
  );
  const handleCountryClick = useCallback(
    (feature: CountryFeature | null) => {
      if (!onCountrySelect) return;
      const nextCode = resolveCountryCodeFromFeature(feature);
      if (!nextCode) return;
      onCountrySelect(nextCode);
    },
    [onCountrySelect],
  );

  const layers = useMemo(() => {
    const result: Array<
      | ScatterplotLayer<ClusteredGeoPoint>
      | GeoJsonLayer<Record<string, unknown>>
    > = [];

    const createPointLayer = (
      id: string,
      data: ClusteredGeoPoint[],
      alpha: number,
    ): ScatterplotLayer<ClusteredGeoPoint> =>
      new ScatterplotLayer<ClusteredGeoPoint>({
        id,
        data,
        getFillColor: withAlpha(pointColor, alpha),
        getPosition: (item) => [item.longitude, item.latitude],
        getRadius: (item) => computeClusterPointRadius(item.count, currentZoom),
        radiusUnits: "pixels",
        radiusMinPixels: 2,
        radiusMaxPixels: 32,
        pickable: false,
      });

    if (outgoingClusters.length > 0 && outgoingAlpha > 0) {
      result.push(
        createPointLayer(
          "overview-geo-points-clustered-outgoing",
          outgoingClusters,
          outgoingAlpha,
        ),
      );
    }

    if (incomingClusters.length > 0 && incomingAlpha > 0) {
      result.push(
        createPointLayer(
          "overview-geo-points-clustered-incoming",
          incomingClusters,
          incomingAlpha,
        ),
      );
    }

    result.push(
      new GeoJsonLayer<Record<string, unknown>>({
        id: "overview-country-outline-hover",
        data: countryGeoJson ?? EMPTY_COUNTRY_FEATURES,
        filled: true,
        stroked: true,
        lineWidthUnits: "pixels",
        lineWidthMinPixels: 0,
        getFillColor: (feature) => {
          const country = resolveCountryCodeFromFeature(feature);
          const measure = country ? countryMeasureMap.get(country) : undefined;
          if (measure) {
            const weight =
              maxMagnitude > 0 ? Math.abs(measure.value) / maxMagnitude : 0;
            const rgb =
              hasNegativeMeasure && measure.value !== 0
                ? measure.value < 0
                  ? measurePalette?.negative
                  : measurePalette?.positive
                : measurePalette?.sequential[continuousChartSlot(weight)];
            return rgb
              ? withAlpha(
                  rgb,
                  hasNegativeMeasure ? Math.round(60 + weight * 160) : 190,
                )
              : [0, 0, 0, 0];
          }
          return countryHoverEnabled &&
            normalizedSelectedCountryCode &&
            country === normalizedSelectedCountryCode
            ? withAlpha(mapAccent, 80)
            : [0, 0, 0, 0];
        },
        getLineColor: (feature) =>
          countryHoverEnabled &&
          normalizedSelectedCountryCode &&
          resolveCountryCodeFromFeature(feature) ===
            normalizedSelectedCountryCode
            ? withAlpha(mapAccent, 255)
            : countryHoverEnabled &&
                resolveCountryFeatureKey(feature) === hoveredCountryKey
              ? withAlpha(mapAccent, 240)
              : [0, 0, 0, 0],
        getLineWidth: (feature) =>
          countryHoverEnabled &&
          normalizedSelectedCountryCode &&
          resolveCountryCodeFromFeature(feature) ===
            normalizedSelectedCountryCode
            ? 3
            : countryHoverEnabled &&
                resolveCountryFeatureKey(feature) === hoveredCountryKey
              ? 2.5
              : 0,
        pickable: countryHoverEnabled,
        onHover: (info) => {
          if (!countryHoverEnabled) return;
          const feature = (info.object as CountryFeature | undefined) ?? null;
          const nextKey = resolveCountryFeatureKey(feature);
          const nextCode = resolveCountryCodeFromFeature(feature);
          const nextName = resolveCountryDisplayNameFromFeature(feature);
          setHoveredCountryKey((prev) => {
            const normalized = nextKey.length > 0 ? nextKey : null;
            return prev === normalized ? prev : normalized;
          });
          setHoveredCountryCode((prev) =>
            prev === nextCode ? prev : nextCode,
          );
          setHoveredCountryName((prev) =>
            prev === nextName ? prev : nextName,
          );
        },
        onClick: (info) => {
          if (!countryHoverEnabled) return;
          const feature = (info.object as CountryFeature | undefined) ?? null;
          handleCountryClick(feature);
        },
        updateTriggers: {
          getFillColor: [
            normalizedSelectedCountryCode,
            countryMeasureMap,
            maxMagnitude,
            mapAccent,
            measurePalette,
            hasNegativeMeasure,
          ],
          getLineColor: [hoveredCountryKey, normalizedSelectedCountryCode],
          getLineWidth: [hoveredCountryKey, normalizedSelectedCountryCode],
        },
      }),
    );

    return result;
  }, [
    countryGeoJson,
    countryHoverEnabled,
    countryMeasureMap,
    maxMagnitude,
    measurePalette,
    hasNegativeMeasure,
    currentZoom,
    handleCountryClick,
    hoveredCountryKey,
    incomingAlpha,
    incomingClusters,
    normalizedSelectedCountryCode,
    outgoingAlpha,
    outgoingClusters,
    pointColor,
    mapAccent,
  ]);

  const hoveredCountryLabel = useMemo(() => {
    if (hoveredCountryCode) {
      return resolveCountryLabel(
        hoveredCountryCode,
        locale,
        messages.common.unknown,
      ).label;
    }
    return hoveredCountryName.trim() || messages.common.unknown;
  }, [hoveredCountryCode, hoveredCountryName, locale, messages.common.unknown]);
  const hoveredCountryCounts = hoveredCountryCode
    ? countryCountMap.get(hoveredCountryCode)
    : null;
  const hoveredReference = hoveredCountryCode
    ? countryMeasureMap.get(hoveredCountryCode)?.reference
    : undefined;
  const hoveredViewsText = numberFormat(
    locale,
    hoveredCountryCounts?.views ?? 0,
  );
  const hoveredVisitorsText = Number.isNaN(hoveredCountryCounts?.visitors)
    ? "—"
    : numberFormat(locale, hoveredCountryCounts?.visitors ?? 0);
  const hoveredSessionsText = Number.isNaN(hoveredCountryCounts?.sessions)
    ? "—"
    : numberFormat(locale, hoveredCountryCounts?.sessions ?? 0);
  const showCountryToolbar = countryHoverEnabled && Boolean(hoveredCountryKey);

  useEffect(() => {
    const map = mapRef.current?.getMap();
    if (!map || !isMobile) return;
    map.jumpTo({ zoom: mobileMinZoom });
    setCurrentZoom(normalizeClusterZoom(mobileMinZoom));
  }, [isMobile, mobileMinZoom]);

  if (loading) {
    return (
      <div className={`flex ${heightClassName} items-center justify-center`}>
        <Spinner className="size-6" />
      </div>
    );
  }

  if (normalizedPoints.length === 0 && countryMeasureMap.size === 0) {
    return (
      <div
        className={`flex ${heightClassName} items-center justify-center text-sm text-muted-foreground`}
      >
        {emptyLabel ?? messages.common.noData}
      </div>
    );
  }

  return (
    <div
      data-geo-map-mode="flat"
      className={`relative ${heightClassName} w-full overflow-hidden${
        bordered ? " border border-border/70" : ""
      }`}
      style={MAP_VIEWPORT_RENDER_ISOLATION_STYLE}
    >
      <Map
        ref={mapRef}
        reuseMaps={reuseMaps}
        initialViewState={mapInitialViewState}
        mapStyle={mapStyle}
        attributionControl={false}
        scrollZoom
        maxPitch={0}
        dragRotate={false}
        pitchWithRotate={false}
        onLoad={(event) =>
          applyVectorBasemapColorOverrides(event.target, effectiveMapTheme)
        }
        onStyleData={(event) =>
          applyVectorBasemapColorOverrides(event.target, effectiveMapTheme)
        }
        onZoom={(event) => {
          const nextZoom = normalizeClusterZoom(event.viewState.zoom);
          setCurrentZoom((prev) =>
            Math.abs(prev - nextZoom) > 0.0001 ? nextZoom : prev,
          );
        }}
      >
        <DeckOverlay interleaved={false} layers={layers} />
      </Map>
      <AnimatePresence>
        {showCountryToolbar ? (
          <motion.div
            key="overview-country-toolbar"
            className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center px-3"
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 12 }}
            transition={{ duration: 0.2, ease: "easeOut" }}
          >
            <div className="inline-flex items-center gap-4 border border-border/70 bg-background/92 px-3 py-2 text-xs shadow-lg backdrop-blur-sm">
              <AutoResizer
                initial
                animateWidth
                animateHeight={false}
                className="inline-flex shrink-0 items-center"
              >
                <AutoTransition
                  className="inline-block"
                  duration={0.2}
                  type="fade"
                  initial={false}
                  presenceMode="wait"
                  customVariants={{
                    initial: { opacity: 0 },
                    animate: { opacity: 1 },
                    exit: { opacity: 0 },
                  }}
                >
                  <span
                    key={`country-${hoveredCountryCode ?? "unknown"}-${hoveredCountryLabel}`}
                    className="whitespace-nowrap font-medium"
                  >
                    {hoveredCountryLabel}
                  </span>
                </AutoTransition>
              </AutoResizer>
              {countryMeasureLabel !== undefined ? (
                <span className="inline-flex min-w-0 items-center gap-1 text-muted-foreground">
                  <span className="truncate">{countryMeasureLabel}:</span>
                  <span className="tabular-nums">
                    {(hoveredCountryCode
                      ? countryMeasureMap.get(hoveredCountryCode)?.text
                      : undefined) ?? "—"}
                  </span>
                  {hoveredReference ? (
                    <>
                      <span className="truncate">
                        {hoveredReference.label}:
                      </span>
                      <span className="tabular-nums">
                        {hoveredReference.text}
                      </span>
                      {hoveredReference.change ? (
                        <span
                          className={`tabular-nums ${
                            hoveredReference.tone === "positive"
                              ? "text-metric-positive"
                              : hoveredReference.tone === "negative"
                                ? "text-metric-negative"
                                : ""
                          }`}
                        >
                          {hoveredReference.change}
                        </span>
                      ) : null}
                    </>
                  ) : null}
                </span>
              ) : (
                <>
                  <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
                    <span>{messages.common.views}:</span>
                    <AutoResizer
                      initial
                      animateWidth
                      animateHeight={false}
                      className="inline-flex shrink-0 items-center"
                    >
                      <AutoTransition
                        className="inline-block"
                        duration={0.2}
                        type="fade"
                        initial={false}
                        presenceMode="wait"
                        customVariants={{
                          initial: { opacity: 0 },
                          animate: { opacity: 1 },
                          exit: { opacity: 0 },
                        }}
                      >
                        <span key={`views-${hoveredViewsText}`}>
                          {hoveredViewsText}
                        </span>
                      </AutoTransition>
                    </AutoResizer>
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
                    <span>{messages.common.visitors}:</span>
                    <AutoResizer
                      initial
                      animateWidth
                      animateHeight={false}
                      className="inline-flex shrink-0 items-center"
                    >
                      <AutoTransition
                        className="inline-block"
                        duration={0.2}
                        type="fade"
                        initial={false}
                        presenceMode="wait"
                        customVariants={{
                          initial: { opacity: 0 },
                          animate: { opacity: 1 },
                          exit: { opacity: 0 },
                        }}
                      >
                        <span key={`visitors-${hoveredVisitorsText}`}>
                          {hoveredVisitorsText}
                        </span>
                      </AutoTransition>
                    </AutoResizer>
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
                    <span>{messages.common.sessions}:</span>
                    <AutoResizer
                      initial
                      animateWidth
                      animateHeight={false}
                      className="inline-flex shrink-0 items-center"
                    >
                      <AutoTransition
                        className="inline-block"
                        duration={0.2}
                        type="fade"
                        initial={false}
                        presenceMode="wait"
                        customVariants={{
                          initial: { opacity: 0 },
                          animate: { opacity: 1 },
                          exit: { opacity: 0 },
                        }}
                      >
                        <span key={`sessions-${hoveredSessionsText}`}>
                          {hoveredSessionsText}
                        </span>
                      </AutoTransition>
                    </AutoResizer>
                  </span>
                </>
              )}
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
