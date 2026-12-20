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

type UrlParameterFields = Readonly<{ query?: string; hash?: string }>;

const parameterKeyPattern = /^[A-Za-z0-9_.~-]{1,64}$/u;
const redactedParameterValue = "redacted";

function parseUrlParameterPolicy(input: unknown) {
  const keys = z.array(z.string().regex(parameterKeyPattern)).max(32);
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

function compileUrlParameterField(
  rule: NonNullable<ReturnType<typeof parseUrlParameterPolicy>["query"]>,
  prefix: "?" | "#",
  lengthLimit: number,
) {
  const selected = new Set(rule.mode === "allow" ? rule.keep : rule.remove);
  const redact = new Set(rule.redact);
  return (input: string | undefined): string | undefined => {
    if (!input) return input;
    if (input[0] !== prefix || input.length > lengthLimit) return "";
    const marker = prefix === "#" && input.startsWith("#?") ? "#?" : prefix;
    const value = input.slice(marker.length);
    if (!value || value.includes("#")) return "";
    const parts = value.split("&");
    if (parts.length > 64) return "";
    const output = new URLSearchParams();
    try {
      for (const part of parts) {
        const equals = part.indexOf("=");
        if (equals < 1) return "";
        const key = decodeURIComponent(
          part.slice(0, equals).replace(/\+/g, " "),
        );
        const plain = decodeURIComponent(
          part.slice(equals + 1).replace(/\+/g, " "),
        );
        if (!parameterKeyPattern.test(key) || /[\p{Cc}\p{Cs}]/u.test(plain))
          return "";
        if (redact.has(key)) output.append(key, redactedParameterValue);
        else if (selected.has(key) === (rule.mode === "allow"))
          output.append(key, plain);
      }
    } catch {
      return "";
    }
    const encoded = output.toString();
    return encoded && marker.length + encoded.length <= lengthLimit
      ? marker + encoded
      : "";
  };
}

/** Application-level URL field projection. No collector or SDK assembly
 * calls this yet: withholding data requires coordinated policy and linking
 * semantics before it can change live collection. */
export function compileUrlParameterPolicy(
  input: unknown,
): (fields: UrlParameterFields) => UrlParameterFields {
  if (input === undefined) return (fields) => fields;
  const { query, hash } = parseUrlParameterPolicy(input);
  const projectQuery = query && compileUrlParameterField(query, "?", 2_048);
  const projectHash = hash && compileUrlParameterField(hash, "#", 1_024);
  return (fields) => ({
    ...(fields.query !== undefined
      ? { query: projectQuery ? projectQuery(fields.query) : fields.query }
      : {}),
    ...(fields.hash !== undefined
      ? { hash: projectHash ? projectHash(fields.hash) : fields.hash }
      : {}),
  });
}
