import { useEffect, useId, useMemo, useRef, useState } from "react";

import {
  type SvgTip,
  SvgTooltipLayer,
  useSvgBox,
  useSvgMotion,
} from "../charts/chart-svg-kit";

/**
 * A dotted world map with one bubble per place, flat or as a globe. The app
 * resolves places to coordinates, formats the values and picks the colours.
 *
 * Unstable: the canvas-charts entry point is not covered by semver yet.
 */

export interface CanvasGeoMarker {
  readonly key: string;
  readonly lon: number;
  readonly lat: number;
  /** Magnitude, which the bubble's area carries. */
  readonly value: number;
  readonly color: string;
  /** The previous period's magnitude, drawn as a dashed ring. */
  readonly prior?: number;
  readonly tip: SvgTip;
  /** Opaque selection handed back to `onSelect`. */
  readonly select?: unknown;
}

export interface CanvasGeoScene {
  readonly name: string;
  readonly projection: "flat" | "globe";
  /** Land dots as [longitude, latitude]. */
  readonly land: readonly (readonly [number, number])[];
  /** Degrees between neighbouring dots. */
  readonly step: number;
  /** Largest first, so smaller bubbles draw on top. */
  readonly markers: readonly CanvasGeoMarker[];
  readonly priorColor: string;
}

const DESIGN = { width: 420, height: 260 };
const TILT = 0.18;
/** Degrees per frame, and the least time between frames. */
const SPIN = 0.25;
const FRAME_MS = 80;
/** A pointer that moved further than this was dragging, not clicking. */
const DRAG_SLOP = 4;

/** `depth` is 1 facing the viewer and 0 at the globe's edge. */
type Projected = { x: number; y: number; depth: number } | null;

/** Land dots by depth: how faint and small each band towards the edge is. */
const DEPTH_BANDS = [
  { opacity: 0.12, size: 0.55 },
  { opacity: 0.22, size: 0.75 },
  { opacity: 0.32, size: 0.9 },
  { opacity: 0.42, size: 1 },
];

function projector(
  projection: CanvasGeoScene["projection"],
  width: number,
  height: number,
  longitude: number,
) {
  if (projection === "flat") {
    // Equirectangular over 80°N to 62°S, which holds every dot and place.
    const scale = Math.min(width / 360, height / 142);
    const left = (width - 360 * scale) / 2;
    const top = (height - 142 * scale) / 2;
    return {
      dot: scale * 0.8,
      radius: 0,
      at: (lon: number, lat: number): Projected =>
        lat > 80 || lat < -62
          ? null
          : {
              x: left + (lon + 180) * scale,
              y: top + (80 - lat) * scale,
              depth: 1,
            },
    };
  }
  const radius = Math.min(width, height) * 0.47;
  return {
    dot: radius / 90,
    radius,
    at: (lon: number, lat: number): Projected => {
      const phi = (lat * Math.PI) / 180;
      const lambda = ((lon - longitude) * Math.PI) / 180;
      const x = Math.cos(phi) * Math.sin(lambda);
      const y = Math.sin(phi);
      const z = Math.cos(phi) * Math.cos(lambda);
      // The far side is hidden.
      const depth = y * Math.sin(TILT) + z * Math.cos(TILT);
      if (depth <= 0) return null;
      return {
        depth,
        x: width / 2 + x * radius,
        y: height / 2 - (y * Math.cos(TILT) - z * Math.sin(TILT)) * radius,
      };
    },
  };
}

export function CanvasGeoChart({
  scene,
  onSelect,
}: {
  readonly scene: CanvasGeoScene;
  readonly onSelect?: (select: unknown) => void;
}) {
  const { ref, box } = useSvgBox(DESIGN);
  const motion = useSvgMotion();
  const globe = scene.projection === "globe";
  // The globe opens on the largest place.
  const [longitude, setLongitude] = useState(scene.markers[0]?.lon ?? 0);
  const shade = useId();
  const [held, setHeld] = useState(false);
  const [visible, setVisible] = useState(false);
  const drag = useRef<{ x: number; moved: number } | null>(null);
  const travelled = useRef(0);

  useEffect(() => {
    const element = ref.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) =>
      setVisible(Boolean(entry?.isIntersecting)),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);

  // A globe hides half the world, so it turns unless someone is reading it.
  const spinning = globe && motion && visible && !held;
  useEffect(() => {
    if (!spinning) return;
    const timer = setInterval(
      () => setLongitude((value) => (value + SPIN) % 360),
      FRAME_MS,
    );
    return () => clearInterval(timer);
  }, [spinning]);

  const view = projector(scene.projection, box.width, box.height, longitude);
  // Zero-length lines with round caps draw every dot as one path.
  const land = useMemo(
    () => {
      const paths = DEPTH_BANDS.map(() => "");
      for (const [lon, lat] of scene.land) {
        const point = view.at(lon, lat);
        if (!point) continue;
        const band = Math.min(
          DEPTH_BANDS.length - 1,
          Math.floor(point.depth * DEPTH_BANDS.length),
        );
        paths[band] += `M${point.x.toFixed(1)} ${point.y.toFixed(1)}h0`;
      }
      return paths;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scene.land, scene.projection, box.width, box.height, globe && longitude],
  );
  const max = Math.max(
    0,
    ...scene.markers.flatMap(({ value, prior }) => [value, prior ?? 0]),
  );
  const largest = Math.min(15, Math.max(5, box.height * 0.06));
  const radiusOf = (value: number) =>
    max > 0 ? Math.max(1.5, Math.sqrt(value / max) * largest) : 0;

  return (
    <SvgTooltipLayer
      tips={scene.markers.map(({ tip }) => tip)}
      className="h-full min-h-0 w-full"
    >
      <div
        ref={ref}
        className={
          "absolute inset-0 overflow-hidden" +
          (globe ? " cursor-grab touch-none active:cursor-grabbing" : "")
        }
        onPointerEnter={() => setHeld(true)}
        onPointerLeave={() => {
          drag.current = null;
          setHeld(false);
        }}
        onPointerDown={(event) => {
          travelled.current = 0;
          if (globe) drag.current = { x: event.clientX, moved: 0 };
        }}
        onPointerMove={(event) => {
          const from = drag.current;
          if (!from) return;
          const delta = event.clientX - from.x;
          from.x = event.clientX;
          from.moved += Math.abs(delta);
          travelled.current = from.moved;
          setLongitude(
            (value) => value - (delta * 90) / Math.max(1, view.radius),
          );
        }}
        onPointerUp={() => (drag.current = null)}
      >
        <svg
          role="img"
          aria-label={scene.name}
          data-canvas-geo={scene.projection}
          viewBox={`0 0 ${box.width} ${box.height}`}
          width="100%"
          height="100%"
          className="block"
        >
          {globe ? (
            <>
              <radialGradient id={shade} cx="0.38" cy="0.32" r="0.75">
                <stop
                  offset="0"
                  className="[stop-color:var(--card)] dark:[stop-color:var(--muted)]"
                />
                <stop
                  offset="1"
                  className="[stop-color:var(--muted)] dark:[stop-color:var(--card)]"
                />
              </radialGradient>
              <circle
                cx={box.width / 2}
                cy={box.height / 2}
                r={view.radius}
                fill={`url(#${shade})`}
                stroke="var(--border)"
              />
            </>
          ) : null}
          {DEPTH_BANDS.map((band, index) =>
            // A flat map has one depth, the nearest.
            land[index] ? (
              <path
                key={band.opacity}
                d={land[index]}
                fill="none"
                stroke="var(--muted-foreground)"
                strokeOpacity={globe ? band.opacity : 0.3}
                strokeWidth={Math.max(1, view.dot * 1.6 * band.size)}
                strokeLinecap="round"
              />
            ) : null,
          )}
          {scene.markers.map((marker, index) => {
            const point = view.at(marker.lon, marker.lat);
            if (!point) return null;
            const radius = radiusOf(marker.value);
            const prior = marker.prior ? radiusOf(marker.prior) : 0;
            // On the globe a bubble lies on the surface: foreshortened towards
            // the edge, and fainter there.
            const lie = globe
              ? `translate(${point.x} ${point.y}) rotate(${
                  (Math.atan2(
                    point.y - box.height / 2,
                    point.x - box.width / 2,
                  ) *
                    180) /
                  Math.PI
                }) scale(${Math.max(0.15, point.depth)} 1)`
              : `translate(${point.x} ${point.y})`;
            const pick =
              onSelect && marker.select !== undefined
                ? () => {
                    if (travelled.current <= DRAG_SLOP) onSelect(marker.select);
                  }
                : undefined;
            return (
              <g
                key={marker.key}
                data-canvas-tip={index}
                data-canvas-geo-marker={marker.key}
                className={pick ? "cursor-pointer" : undefined}
                role={pick ? "button" : undefined}
                tabIndex={pick ? 0 : undefined}
                aria-label={pick ? marker.tip.title : undefined}
                onClick={pick}
                onKeyDown={
                  pick
                    ? (event) => {
                        if (event.key !== "Enter" && event.key !== " ") return;
                        event.preventDefault();
                        travelled.current = 0;
                        pick();
                      }
                    : undefined
                }
              >
                <g
                  transform={lie}
                  opacity={globe ? 0.35 + 0.65 * point.depth : undefined}
                >
                  {/* A small bubble still has room to be pointed at. */}
                  <circle r={Math.max(7, radius, prior)} fill="transparent" />
                  <circle
                    r={radius}
                    fill={marker.color}
                    fillOpacity={0.55}
                    stroke={marker.color}
                    strokeOpacity={0.8}
                    vectorEffect="non-scaling-stroke"
                  />
                  {prior > 0 ? (
                    <circle
                      data-canvas-reference
                      r={prior}
                      fill="none"
                      stroke={scene.priorColor}
                      strokeWidth={1.5}
                      strokeDasharray="3 2"
                      vectorEffect="non-scaling-stroke"
                    />
                  ) : null}
                </g>
              </g>
            );
          })}
        </svg>
      </div>
    </SvgTooltipLayer>
  );
}
