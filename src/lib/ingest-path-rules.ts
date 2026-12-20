import { z } from "zod";

export const exactAliasPath = z
  .string()
  .max(512)
  .regex(/^\/(?:[A-Za-z0-9._~:-]+\/)*[A-Za-z0-9._~:-]*$/u)
  .refine(
    (value) =>
      value === value.trim() &&
      value !== "/__insightflare_path_withheld__" &&
      !value.split("/").some((segment) => segment === "." || segment === ".."),
  );

/** Initial server-only rule vocabulary: finite exact path aliases, no scripts
 * or supplied regular expressions. Stored config belongs to the site.
 * This opt-in slice covers v7 Visit and linked ordinary-event pathname
 * preparation only. Ordinary event name/property mappings, referrer/host
 * aliases, legacy /collect, and trusted API routes are not implemented. */
export const IngestPathRuleConfig = z.strictObject({
  pathAliases: z
    .array(z.strictObject({ from: exactAliasPath, to: exactAliasPath }))
    .max(64),
});

/** Errors crossing the configuration HTTP boundary never echo path values. */
export class IngestPathRulesValidationError extends Error {
  constructor() {
    super("Invalid ingest path rules");
  }
}

export function assertIngestPathRules(input: unknown): void {
  try {
    compileIngestPathRules(input);
  } catch {
    throw new IngestPathRulesValidationError();
  }
}

export type ExactPathRules = z.infer<typeof IngestPathRuleConfig>;

export type CompiledIngestPathRules = (pathname: string) => string;

/** Compile once per configuration snapshot, not per fact. Reject chains and
 * cycles rather than making normalization depend on rule order. */
export function compileIngestPathRules(
  input: unknown,
): CompiledIngestPathRules {
  const { pathAliases } = IngestPathRuleConfig.parse(input);
  const aliases = new Map<string, string>();
  for (const { from, to } of pathAliases) {
    if (aliases.has(from)) throw new Error("duplicate_path_alias");
    aliases.set(from, to);
  }
  for (const to of aliases.values()) {
    if (aliases.has(to)) throw new Error("chained_path_alias");
  }
  return (pathname) => aliases.get(pathname) ?? pathname;
}

/** privacyAllows is the existing site's authoritative, non-mutating path
 * guard. No alias can make a blocked input valid or produce a blocked output.
 * This does not prove that an input is free of identifying information:
 * browser-side privacy filtering still runs before uploading any payload. */
export function prepareIngestPath(
  pathname: string,
  privacyAllows: (pathname: string) => boolean,
  normalize: CompiledIngestPathRules,
): string | null {
  if (!privacyAllows(pathname)) return null;
  const next = normalize(pathname);
  return next === pathname || privacyAllows(next) ? next : null;
}
