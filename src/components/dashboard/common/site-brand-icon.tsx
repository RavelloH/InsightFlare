import {
  ResolvedSiteIcon,
  siteIconMonogram,
} from "@insightflare/product-ui/site-icon";

import type { ProjectType } from "@/lib/project-type";

import { PROJECT_TYPE_ICONS } from "./project-type-icons";

interface SiteBrandIconProps {
  siteId?: string;
  siteName: string;
  domain: string;
  iconSrc?: string | null;
  projectType?: ProjectType;
  size?: "sm" | "md";
  className?: string;
}

export function SiteBrandIcon({
  siteName,
  domain,
  iconSrc,
  projectType,
  size = "sm",
  className,
}: SiteBrandIconProps) {
  const Icon = projectType ? PROJECT_TYPE_ICONS[projectType] : null;
  return (
    <ResolvedSiteIcon
      label={domain}
      iconPath={iconSrc}
      fallback={
        Icon ? (
          <Icon className="size-3/4" aria-hidden />
        ) : (
          siteIconMonogram(siteName)
        )
      }
      size={size === "md" ? 20 : 16}
      className={className}
      fallbackClassName="rounded-none bg-muted"
    />
  );
}
