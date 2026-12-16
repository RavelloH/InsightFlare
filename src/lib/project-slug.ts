export interface ProjectSlugSource {
  id: string;
  domain: string;
  projectSlug?: string | null;
}

/** Matches the legacy domain-to-private-route normalization. */
export function normalizeProjectSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Resolve the persisted route, falling back only for pre-migration/demo data. */
export function getProjectSlug(project: ProjectSlugSource): string {
  const persisted = project.projectSlug?.trim();
  if (persisted) return persisted;
  return normalizeProjectSlug(project.domain || "") || project.id.slice(0, 8);
}

/** New projects derive their initial stable private route from the display name. */
export function createProjectSlug(name: string, siteId: string): string {
  return (
    normalizeProjectSlug(name).slice(0, 120).replace(/-+$/g, "") ||
    siteId.slice(0, 8)
  );
}

/** Explicit edits accept human input but always persist a bounded URL-safe slug. */
export function normalizeExplicitProjectSlug(value: string): string | null {
  const normalized = normalizeProjectSlug(value);
  return normalized.length > 0 && normalized.length <= 255 ? normalized : null;
}
