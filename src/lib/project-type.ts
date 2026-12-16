import { normalizeSiteDomain } from "@/lib/site-settings";

/** Stored types are broader than the types currently open for creation. */
export const PROJECT_TYPES = ["web", "app", "server"] as const;
export type ProjectType = (typeof PROJECT_TYPES)[number];
export const CREATABLE_PROJECT_TYPE = "web" satisfies ProjectType;

export function parseProjectType(value: unknown): ProjectType | null {
  return PROJECT_TYPES.find((type) => type === value) ?? null;
}

export function isCreatableProjectType(value: unknown): value is "web" {
  return value === CREATABLE_PROJECT_TYPE;
}

/** Missing type is the legacy Web protocol. Never coerce an explicit input. */
export function isWebProjectInput(body: object): boolean {
  return (
    (!("type" in body) || isCreatableProjectType(body.type)) &&
    (!("projectType" in body) || isCreatableProjectType(body.projectType)) &&
    !("project_type" in body)
  );
}

export function hasProjectTypeField(body: object): boolean {
  return "type" in body || "projectType" in body || "project_type" in body;
}

/** Keep legacy display spelling and receipt hashes; validate the effective tracking host. */
export function normalizeWebDomain(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const domain = value.trim();
  if (!domain || domain.length > 255) return null;
  const host = normalizeSiteDomain(domain);
  if (
    !host ||
    host
      .split(".")
      .some((label) => !label || label.startsWith("-") || label.endsWith("-"))
  )
    return null;
  return domain;
}
