import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { API_KEY_SCOPES } from "@/lib/edge/auth/api-key-store";

const ROOT = resolve(import.meta.dirname, "..");
export const SKILLS_TEMPLATE_PATH = resolve(
  ROOT,
  "scripts",
  "skills-template.json",
);
export const SKILLS_OUTPUT_PATH = resolve(ROOT, "docs", "skills.json");

const TEMPLATE_PLACEHOLDERS = new Set(["baseUrl", "version"]);
const PLACEHOLDER_PATTERN = /\$\{([^}]+)\}/g;

export type SkillsManifest = Record<string, unknown>;

export function readSkillsTemplate(
  path = SKILLS_TEMPLATE_PATH,
): SkillsManifest {
  return JSON.parse(readFileSync(path, "utf8")) as SkillsManifest;
}

function renderValue(
  value: unknown,
  variables: Record<string, string>,
): unknown {
  if (typeof value === "string") {
    return value.replace(PLACEHOLDER_PATTERN, (match, name: string) => {
      if (!TEMPLATE_PLACEHOLDERS.has(name)) {
        throw new Error(`Unknown skills template placeholder: ${match}`);
      }
      return variables[name];
    });
  }
  if (Array.isArray(value))
    return value.map((item) => renderValue(item, variables));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      renderValue(item, variables),
    ]),
  );
}

export function renderSkillsManifest(
  version: string,
  template = readSkillsTemplate(),
): SkillsManifest {
  if (!version) throw new Error("Skills manifest version must not be empty.");
  return renderValue(template, {
    baseUrl: "${baseUrl}",
    version,
  }) as SkillsManifest;
}

export function serializeSkillsManifest(manifest: SkillsManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function extractSkillsPermissionOptionIds(
  manifest: SkillsManifest,
): string[] | null {
  const credentialGuidance = manifest.credentialGuidance as
    Record<string, unknown> | undefined;
  const apiKeyCreation = credentialGuidance?.apiKeyCreation as
    Record<string, unknown> | undefined;
  const creationDialog = apiKeyCreation?.creationDialog as
    Record<string, unknown> | undefined;
  const fields = creationDialog?.fields as Record<string, unknown> | undefined;
  const permissions = fields?.permissions as
    Record<string, unknown> | undefined;
  const options = permissions?.options;

  if (!Array.isArray(options)) return null;

  return options.map((option) => {
    if (
      option &&
      typeof option === "object" &&
      typeof (option as Record<string, unknown>).id === "string"
    ) {
      return (option as Record<string, unknown>).id as string;
    }
    return "";
  });
}

export function validateSkillsManifestScopes(
  manifest: SkillsManifest,
  expectedScopes: readonly string[] = API_KEY_SCOPES,
): string[] {
  const optionIds = extractSkillsPermissionOptionIds(manifest);
  if (optionIds === null) {
    return [
      "skills manifest is missing credentialGuidance.apiKeyCreation.creationDialog.fields.permissions.options array.",
    ];
  }

  const issues: string[] = [];
  if (optionIds.some((id) => id.length === 0)) {
    issues.push(
      "skills manifest contains a permission option without a non-empty string id.",
    );
  }

  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const id of optionIds) {
    if (id.length === 0) continue;
    if (seen.has(id)) {
      duplicates.add(id);
    } else {
      seen.add(id);
    }
  }

  const expectedSet = new Set(expectedScopes);
  const missing = expectedScopes.filter((scope) => !seen.has(scope));
  const unknown = [...seen].filter((scope) => !expectedSet.has(scope));

  if (duplicates.size > 0) {
    issues.push(
      `Duplicate permission scope(s) in skills manifest: ${[...duplicates].join(", ")}`,
    );
  }
  if (missing.length > 0) {
    issues.push(
      `Missing API key scope(s) in skills manifest: ${missing.join(", ")}`,
    );
  }
  if (unknown.length > 0) {
    issues.push(
      `Unknown permission scope(s) in skills manifest: ${unknown.join(", ")}`,
    );
  }
  if (
    issues.length === 0 &&
    (optionIds.length !== expectedScopes.length ||
      optionIds.some((id, index) => id !== expectedScopes[index]))
  ) {
    issues.push(
      `Permission scope order in skills manifest (${optionIds.join(", ")}) does not match API_KEY_SCOPES (${expectedScopes.join(", ")}).`,
    );
  }

  return issues;
}
