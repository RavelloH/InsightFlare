import { z } from "zod";

import type { ParsedBlockingRules } from "./blocking/contract";
import {
  compileUrlParameterProjection,
  isUrlParameterKey,
  type UrlParameterFields,
  type UrlParameterPolicy,
} from "./events/url-parameter-projection";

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

export const NUMERIC_PATH_SEGMENT = "{id}";
const decimalSegment = /^[0-9]{1,18}$/;
const numericAliasPath = z
  .string()
  .max(512)
  .refine((path) => {
    const segments = path.split("/");
    const index = segments.indexOf(NUMERIC_PATH_SEGMENT);
    if (index < 1 || index !== segments.lastIndexOf(NUMERIC_PATH_SEGMENT))
      return false;
    segments[index] = "0";
    return exactAliasPath.safeParse(segments.join("/")).success;
  });

/** Optional, server-only normalization for v7 Visits and linked ordinary
 * events. Legacy /collect, standalone events and trustworthy API sources
 * retain their existing paths. */
export const IngestPathRuleConfig = z
  .strictObject({
    pathAliases: z
      .array(z.strictObject({ from: exactAliasPath, to: exactAliasPath }))
      .max(64),
    numericPathRules: z
      .array(z.strictObject({ from: numericAliasPath, to: exactAliasPath }))
      .max(64)
      .optional(),
  })
  .refine(
    ({ pathAliases, numericPathRules }) =>
      pathAliases.length + (numericPathRules?.length ?? 0) <= 64,
  );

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

export type IngestPathRules = z.infer<typeof IngestPathRuleConfig>;

export type CompiledIngestPathRules = (
  pathname: string,
  options?: "exact-only",
) => string;

type NumericRule = { parts: string[]; index: number; to: string };

function matches(rule: NumericRule, parts: readonly string[]): boolean {
  return (
    parts.length === rule.parts.length &&
    rule.parts.every((part, i) =>
      i === rule.index ? decimalSegment.test(parts[i]) : part === parts[i],
    )
  );
}

function overlaps(left: NumericRule, right: NumericRule): boolean {
  return (
    left.parts.length === right.parts.length &&
    left.parts.every((part, i) => {
      if (i === left.index)
        return i === right.index || decimalSegment.test(right.parts[i]);
      return i === right.index
        ? decimalSegment.test(part)
        : part === right.parts[i];
    })
  );
}

/** Compile once per configuration snapshot, not per fact. Exact sources
 * override numeric templates. Numeric templates must not overlap each other,
 * and no target may be another source. Matching does not decode the path. */
export function compileIngestPathRules(
  input: unknown,
): CompiledIngestPathRules {
  const { pathAliases, numericPathRules = [] } =
    IngestPathRuleConfig.parse(input);
  const aliases = new Map<string, string>();
  for (const { from, to } of pathAliases) {
    if (aliases.has(from)) throw new Error("duplicate_path_alias");
    aliases.set(from, to);
  }

  const numeric: NumericRule[] = [];
  for (const { from, to } of numericPathRules) {
    const parts = from.split("/");
    const rule = { parts, index: parts.indexOf(NUMERIC_PATH_SEGMENT), to };
    if (numeric.some((other) => overlaps(other, rule)))
      throw new Error("overlapping_numeric_paths");
    numeric.push(rule);
  }

  function getNumeric(pathname: string): string | undefined {
    if (!numeric.length) return;
    const parts = pathname.split("/");
    return numeric.find((rule) => matches(rule, parts))?.to;
  }

  for (const to of [...aliases.values(), ...numeric.map((rule) => rule.to)]) {
    if (aliases.has(to) || getNumeric(to) !== undefined)
      throw new Error("chained_path_alias");
  }

  return (pathname, options) =>
    aliases.get(pathname) ??
    (options === "exact-only" ? undefined : getNumeric(pathname)) ??
    pathname;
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

export function parseUrlParameterPolicy(input: unknown): UrlParameterPolicy {
  const keys = z.array(z.string().refine(isUrlParameterKey)).max(32);
  const field = z.discriminatedUnion("mode", [
    z.strictObject({
      mode: z.literal("allow"),
      keep: keys,
      redact: keys,
    }),
    z.strictObject({
      mode: z.literal("remove"),
      remove: keys,
      redact: keys,
    }),
  ]);
  const policy = z
    .strictObject({ query: field.optional(), hash: field.optional() })
    .parse(input);
  let total = 0;
  for (const part of [policy.query, policy.hash]) {
    if (!part) continue;
    const names = [
      ...(part.mode === "allow" ? part.keep : part.remove),
      ...part.redact,
    ];
    if (new Set(names).size !== names.length)
      throw Error("duplicate_url_parameter_rule");
    total += names.length;
  }
  if ((!policy.query && !policy.hash) || total > 32)
    throw Error("invalid_url_parameter_policy");
  return policy;
}

export class UrlParameterPolicyError extends Error {}

export function prepareUrlParameterPolicy(
  input: unknown,
  blocking: ParsedBlockingRules,
): UrlParameterPolicy | undefined {
  if (input === undefined || input === false) return;
  let policy: UrlParameterPolicy;
  try {
    policy = parseUrlParameterPolicy(input);
  } catch {
    throw new UrlParameterPolicyError("Invalid URL parameter policy");
  }
  // Browsers cannot withhold facts a blocking rule still needs. Apply this
  // to the merged policy and recheck on both issuance and ingestion.
  if (
    !blocking.ok ||
    blocking.fields.queryParameters.rules.length > 0 ||
    blocking.fields.referrers.rules.length > 0
  )
    throw new UrlParameterPolicyError(
      "URL parameter filtering conflicts with query or referrer blocking rules",
    );
  return policy;
}

/** Prepare application-owned settings. Validation stays out of the SDK. */
export function compileUrlParameterPolicy(
  input: unknown,
): (fields: UrlParameterFields) => UrlParameterFields {
  return input === undefined
    ? (fields) => fields
    : compileUrlParameterProjection(parseUrlParameterPolicy(input));
}
