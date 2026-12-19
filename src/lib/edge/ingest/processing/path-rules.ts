import { z } from "zod";

const exactPath = z
  .string()
  .max(512)
  .regex(/^\/(?:[A-Za-z0-9._~:-]+\/)*[A-Za-z0-9._~:-]*$/u)
  .refine(
    (value) =>
      value === value.trim() &&
      !value.split("/").some((segment) => segment === "." || segment === ".."),
  );

/** Initial server-only rule vocabulary: finite exact path aliases, no scripts
 * or supplied regular expressions. Stored config belongs to the site. */
export const IngestPathRuleConfig = z.strictObject({
  pathAliases: z
    .array(z.strictObject({ from: exactPath, to: exactPath }))
    .max(64),
});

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
