-- Persist private project routes independently from display domains and public shares.
-- Keep the existing sites/site_identities/site_pk identities and every analytics table intact.
-- Historical records, including damaged rows without a domain, are all Web.
ALTER TABLE sites ADD COLUMN project_type TEXT NOT NULL DEFAULT 'web'
  CHECK (project_type IN ('web', 'app', 'server'));

ALTER TABLE sites ADD COLUMN project_slug TEXT
  CHECK (project_slug IS NULL OR length(project_slug) BETWEEN 1 AND 255);

-- Reproduce the existing safeSlug(domain) normalization using SQLite primitives.
-- For ambiguous legacy routes, keep the newest site's canonical route (the same
-- row selected first by the existing created_at DESC dashboard listing) and give
-- older ambiguous rows a deterministic ID-qualified route.
WITH RECURSIVE slug_scan (
  id, team_id, created_at, domain, position, slug, last_was_separator
) AS (
  SELECT id, team_id, created_at, lower(trim(replace(replace(domain, char(8490), 'k'), char(304), 'i' || char(775)))), 1, '', 1
  FROM sites
  UNION ALL
  SELECT
    id,
    team_id,
    created_at,
    domain,
    position + 1,
    CASE
      WHEN unicode(substr(domain, position, 1)) BETWEEN 48 AND 57
        OR unicode(substr(domain, position, 1)) BETWEEN 65 AND 90
        OR unicode(substr(domain, position, 1)) BETWEEN 97 AND 122
        THEN slug || substr(domain, position, 1)
      WHEN length(slug) > 0 AND last_was_separator = 0
        THEN slug || '-'
      ELSE slug
    END,
    CASE
      WHEN unicode(substr(domain, position, 1)) BETWEEN 48 AND 57
        OR unicode(substr(domain, position, 1)) BETWEEN 65 AND 90
        OR unicode(substr(domain, position, 1)) BETWEEN 97 AND 122
        THEN 0
      ELSE 1
    END
  FROM slug_scan
  WHERE position <= length(domain)
), base_slugs AS (
  SELECT
    id,
    team_id,
    created_at,
    coalesce(nullif(trim(slug, '-'), ''), substr(id, 1, 8)) AS base_slug
  FROM slug_scan
  WHERE position > length(domain)
), ranked_slugs AS (
  SELECT
    id,
    team_id,
    base_slug,
    row_number() OVER (
      PARTITION BY team_id, base_slug
      ORDER BY created_at DESC, id ASC
    ) AS duplicate_rank
  FROM base_slugs
), candidate_slugs AS (
  SELECT
    id, team_id, base_slug,
    CASE
      WHEN duplicate_rank = 1 AND NOT EXISTS (
        SELECT 1 FROM sites AS id_owner
        WHERE id_owner.team_id = ranked_slugs.team_id
          AND id_owner.id = ranked_slugs.base_slug
          AND id_owner.id <> ranked_slugs.id
      ) THEN base_slug
      ELSE rtrim(substr(base_slug, 1, 200), '-') || '-legacy-' || replace(id, '-', '')
    END AS project_slug
  FROM ranked_slugs
), resolved_slugs AS (
  SELECT candidate.id, CASE
    WHEN length(candidate.project_slug) > 255
      OR (candidate.project_slug <> candidate.base_slug AND EXISTS (
        SELECT 1 FROM candidate_slugs AS other
        WHERE other.team_id = candidate.team_id
          AND other.id <> candidate.id
          AND other.project_slug = candidate.project_slug
      ))
      OR EXISTS (
        SELECT 1 FROM sites AS id_owner
        WHERE id_owner.team_id = candidate.team_id
          AND id_owner.id <> candidate.id
          AND id_owner.id = candidate.project_slug
      ) THEN candidate.id
    ELSE candidate.project_slug
  END AS project_slug
  FROM candidate_slugs AS candidate
)
UPDATE sites
SET project_slug = (
  SELECT resolved_slugs.project_slug
  FROM resolved_slugs
  WHERE resolved_slugs.id = sites.id
);

-- Fail the migration rather than silently assigning ambiguous private routes.
SELECT CASE
  WHEN EXISTS (
    SELECT 1
    FROM sites AS left_site
    INNER JOIN sites AS right_site
      ON right_site.team_id = left_site.team_id
      AND right_site.project_slug = left_site.project_slug
      AND right_site.id > left_site.id
  ) THEN json('project_slug_backfill_collision')
  WHEN EXISTS (
    SELECT 1 FROM sites WHERE project_slug IS NULL OR project_slug = ''
  ) THEN json('project_slug_backfill_incomplete')
  WHEN EXISTS (
    SELECT 1
    FROM sites AS slug_owner
    INNER JOIN sites AS id_owner
      ON id_owner.team_id = slug_owner.team_id
      AND id_owner.id = slug_owner.project_slug
      AND id_owner.id <> slug_owner.id
  ) THEN json('project_slug_backfill_id_collision')
  ELSE 1
END;

CREATE UNIQUE INDEX idx_sites_team_project_slug
  ON sites(team_id, project_slug)
  WHERE project_slug IS NOT NULL;
