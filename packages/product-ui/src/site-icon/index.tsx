import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";

import { cn } from "../utils/cn";

const FILTER_ID = "insightflare-adaptive-site-icon-dark";
const SVG_NS = "http://www.w3.org/2000/svg";

/** A rendering-only filter: no canvas readback, CORS fetch, or brand list. */
export function ensureAdaptiveSiteIconFilter(doc: Document): void {
  if (doc.getElementById(FILTER_ID)) return;
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "0");
  svg.setAttribute("height", "0");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "absolute pointer-events-none");
  const filter = doc.createElementNS(SVG_NS, "filter");
  filter.setAttribute("id", FILTER_ID);
  filter.setAttribute("color-interpolation-filters", "sRGB");
  for (const [name, value] of Object.entries({
    x: "0%",
    y: "0%",
    width: "100%",
    height: "100%",
  }))
    filter.setAttribute(name, value);
  const primitive = (name: string, attrs: Record<string, string>) => {
    const node = doc.createElementNS(SVG_NS, name);
    for (const [key, value] of Object.entries(attrs))
      node.setAttribute(key, value);
    filter.appendChild(node);
  };
  // Work on opaque RGB to keep the decision independent of antialiasing alpha.
  primitive("feColorMatrix", {
    in: "SourceGraphic",
    values: "1 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 0 1",
    result: "opaque",
  });
  primitive("feColorMatrix", {
    in: "opaque",
    type: "saturate",
    values: "0",
    result: "gray",
  });
  primitive("feBlend", {
    in: "opaque",
    in2: "gray",
    mode: "difference",
    result: "chroma",
  });
  // Fade out inversion as chroma or luminance increases.
  primitive("feColorMatrix", {
    in: "chroma",
    values: "0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 -6 -6 -6 0 1.2",
    result: "neutral",
  });
  primitive("feColorMatrix", {
    in: "opaque",
    values: "0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 -.85 -2.86 -.29 0 1.4",
    result: "dark",
  });
  primitive("feComposite", {
    in: "neutral",
    in2: "dark",
    operator: "in",
    result: "mask",
  });
  primitive("feColorMatrix", {
    in: "SourceGraphic",
    values: "-1 0 0 0 1 0 -1 0 0 1 0 0 -1 0 1 0 0 0 1 0",
    result: "inverse",
  });
  primitive("feComposite", {
    in: "inverse",
    in2: "mask",
    operator: "in",
    result: "bright",
  });
  primitive("feComposite", {
    in: "SourceGraphic",
    in2: "mask",
    operator: "out",
    result: "original",
  });
  // The two masks partition the original alpha, so add the premultiplied results.
  primitive("feComposite", {
    in: "bright",
    in2: "original",
    operator: "arithmetic",
    k2: "1",
    k3: "1",
  });
  const defs = doc.createElementNS(SVG_NS, "defs");
  defs.appendChild(filter);
  svg.appendChild(defs);
  doc.body.appendChild(svg);
}

export function resolveFaviconUrlForLabel(value: string): string | null {
  const raw = value.trim();
  if (!raw || (raw.startsWith("/") && !raw.startsWith("//"))) return null;
  try {
    const parsed = new URL(
      raw.startsWith("//")
        ? "https:" + raw
        : /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
          ? raw
          : "https://" + raw,
    );
    if (
      !["https:", "http:"].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password
    )
      return null;
    return parsed.origin + "/favicon.ico";
  } catch {
    return null;
  }
}

export function siteIconMonogram(value: string): string {
  return value.trim().slice(0, 1).toUpperCase() || "?";
}

export interface AdaptiveSiteIconProps {
  src?: string | null;
  fallback: ReactNode;
  size?: number;
  className?: string;
  imageClassName?: string;
  fallbackClassName?: string;
  onImageError?: () => void;
}

/** Native lazy loading, one image request, and a stable-size fallback. */
export function AdaptiveSiteIcon(props: AdaptiveSiteIconProps) {
  return <AdaptiveSiteIconImage key={props.src || ""} {...props} />;
}

function AdaptiveSiteIconImage({
  src,
  fallback,
  size = 16,
  className,
  imageClassName,
  fallbackClassName,
  onImageError,
}: AdaptiveSiteIconProps) {
  const [status, setStatus] = useState<"pending" | "loaded" | "failed">(
    "pending",
  );
  useEffect(() => {
    if (src) ensureAdaptiveSiteIconFilter(document);
  }, [src]);
  const visible = !!src && status === "loaded";
  // A server-rendered image may complete before React attaches its events.
  const handleImageRef = useCallback((node: HTMLImageElement | null) => {
    if (node?.complete && node.naturalWidth > 0) {
      setStatus("loaded");
    }
  }, []);
  return (
    <span
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center",
        className,
      )}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {/* Both layers stay mounted during loading: no duplicate image request. */}
      <span
        data-site-icon-fallback=""
        className={cn(
          "pointer-events-none absolute inset-0 inline-flex items-center justify-center rounded-[2px] bg-card text-[10px] font-medium leading-none text-muted-foreground transition-opacity duration-[180ms] ease-in-out motion-reduce:transition-none",
          visible ? "opacity-0" : "opacity-100",
          fallbackClassName,
        )}
      >
        {fallback}
      </span>
      {src && status !== "failed" && (
        <img
          ref={handleImageRef}
          data-adaptive-icon-inversion
          src={src}
          alt=""
          width={size}
          height={size}
          className={cn(
            "block shrink-0 object-contain transition-opacity duration-[180ms] ease-in-out motion-reduce:transition-none dark:[filter:url(#insightflare-adaptive-site-icon-dark)]",
            visible ? "opacity-100" : "opacity-0",
            imageClassName,
          )}
          loading="lazy"
          decoding="async"
          onLoad={() => setStatus("loaded")}
          onError={() => {
            setStatus("failed");
            onImageError?.();
          }}
        />
      )}
    </span>
  );
}

export interface SiteIconResolver {
  cachedIcon: (origin: string) => string | null | undefined;
  discoverIcon: (origin: string) => Promise<string | null>;
}

const SiteIconResolverContext = createContext<SiteIconResolver | null>(null);

export function SiteIconResolverProvider({
  resolver,
  children,
}: {
  resolver: SiteIconResolver | null;
  children: ReactNode;
}) {
  return (
    <SiteIconResolverContext.Provider value={resolver}>
      {children}
    </SiteIconResolverContext.Provider>
  );
}

type ResolvedSiteIconProps = Omit<
  AdaptiveSiteIconProps,
  "src" | "onImageError"
> & {
  label?: string | null;
  iconPath?: string | null;
};

/** Source selection is shared; the renderer remains unaware of API/auth. */
export function ResolvedSiteIcon({
  label,
  iconPath,
  ...props
}: ResolvedSiteIconProps) {
  const explicit = iconPath?.trim() || null;
  const src = explicit || (label ? resolveFaviconUrlForLabel(label) : null);
  return (
    <ResolvedSiteIconInstance
      key={JSON.stringify([src, explicit])}
      src={src}
      discoverable={!explicit}
      {...props}
    />
  );
}

function ResolvedSiteIconInstance({
  src,
  discoverable,
  ...props
}: Omit<AdaptiveSiteIconProps, "onImageError"> & { discoverable: boolean }) {
  const resolver = useContext(SiteIconResolverContext);
  const origin =
    discoverable && src?.startsWith("https://") ? new URL(src).origin : null;
  const [failed, setFailed] = useState(false);
  const [discovered, setDiscovered] = useState<string | null | undefined>();
  useEffect(() => {
    if (!resolver || !origin) return;
    const cached = resolver.cachedIcon(origin);
    if (cached !== undefined) setDiscovered(cached);
  }, [resolver, origin]);
  useEffect(() => {
    if (!resolver || !origin || !failed || discovered !== undefined) return;
    let active = true;
    void resolver.discoverIcon(origin).then(
      (value) => {
        if (active) setDiscovered(value);
      },
      () => {
        if (active) setDiscovered(null);
      },
    );
    return () => {
      active = false;
    };
  }, [resolver, origin, failed, discovered]);
  return (
    <AdaptiveSiteIcon
      {...props}
      src={resolver && origin && discovered ? discovered : src}
      onImageError={() => setFailed(true)}
    />
  );
}

export function DomainOrUrlIcon({
  label,
  iconPath,
  unknownLabel,
  fallbackLabel,
  className,
  fallbackClassName,
}: {
  label: string;
  iconPath?: string;
  unknownLabel: string;
  fallbackLabel?: string;
  className?: string;
  fallbackClassName?: string;
}) {
  const normalized = label.trim();
  const unknown = !normalized || normalized === unknownLabel;
  return (
    <ResolvedSiteIcon
      label={unknown ? null : normalized}
      iconPath={iconPath}
      fallback={siteIconMonogram(unknown ? "" : (fallbackLabel ?? normalized))}
      className={className}
      fallbackClassName={fallbackClassName}
    />
  );
}

export { siteIconContract } from "./site-icon.contract";
