import {
  AdaptiveSiteIcon,
  resolveFaviconUrlForLabel,
  siteIconMonogram,
} from "@insightflare/product-ui/site-icon";

interface SiteBrandIconProps {
  siteId?: string;
  siteName: string;
  domain: string;
  iconSrc?: string | null;
  size?: "sm" | "md";
  className?: string;
}

export function SiteBrandIcon({
  siteName,
  domain,
  iconSrc,
  size = "sm",
  className,
}: SiteBrandIconProps) {
  const src = String(iconSrc || "").trim() || resolveFaviconUrlForLabel(domain);
  return (
    <AdaptiveSiteIcon
      src={src}
      fallback={siteIconMonogram(siteName)}
      size={size === "md" ? 20 : 16}
      className={className}
      fallbackClassName="rounded-none bg-muted"
    />
  );
}
