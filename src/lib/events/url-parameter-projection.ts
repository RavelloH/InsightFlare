// Shared by application collectors and the optional browser projection scope.
// Pure URL component handling; no app validator or browser initialization.
export type UrlParameterFields = Readonly<{ query?: string; hash?: string }>;
export type UrlParameterRule = Readonly<
  | { mode: "allow"; keep: readonly string[]; redact: readonly string[] }
  | { mode: "remove"; remove: readonly string[]; redact: readonly string[] }
>;
export type UrlParameterPolicy = Readonly<{
  query?: UrlParameterRule;
  hash?: UrlParameterRule;
}>;

const parameterKeyPattern = /^[A-Za-z0-9_.~-]{1,64}$/u;
export const isUrlParameterKey = (value: string): boolean =>
  parameterKeyPattern.test(value);

const redactedParameterValue = "redacted";

function compileUrlParameterField(
  rule: UrlParameterRule,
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
        if (!isUrlParameterKey(key) || /[\p{Cc}\p{Cs}]/u.test(plain)) return "";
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

/** Compile validated settings once, then project only collection copies. */
export function compileUrlParameterProjection({
  query,
  hash,
}: UrlParameterPolicy): (fields: UrlParameterFields) => UrlParameterFields {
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
