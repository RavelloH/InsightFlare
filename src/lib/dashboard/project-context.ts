import type { SiteData } from "@/lib/dashboard-api/contract/types";
import { getProjectSlug } from "@/lib/project-slug";
import type { ProjectType } from "@/lib/project-type";

/** Internal project view over the stable, backwards-compatible site identity. */
export interface ProjectContext {
  id: string;
  siteId: string;
  teamId: string;
  name: string;
  slug: string;
  domain: string | null;
  type: ProjectType;
  publicEnabled: boolean;
  publicSlug: string | null;
}

export function toProjectContext(
  site: SiteData & { slug?: string },
): ProjectContext {
  const domain = site.domain.trim();
  return {
    id: site.id,
    siteId: site.id,
    teamId: site.teamId,
    name: site.name,
    slug: site.projectSlug?.trim() || site.slug || getProjectSlug(site),
    domain: domain || null,
    type: site.projectType ?? "web",
    publicEnabled: Boolean(site.publicEnabled),
    publicSlug: site.publicSlug || null,
  };
}
