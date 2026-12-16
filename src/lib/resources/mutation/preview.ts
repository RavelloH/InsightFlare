/** Bounded, caller-visible field previews. They do not reserve a version or
 * promise that a later mutation will succeed. */
const MAX_VALUE_LENGTH = 1024;
function bounded(value: unknown): unknown {
  if (value === undefined) return null;
  const encoded = JSON.stringify(value);
  return encoded && encoded.length > MAX_VALUE_LENGTH
    ? {
        truncated: true,
        jsonPrefix: encoded.slice(0, MAX_VALUE_LENGTH),
        jsonLength: encoded.length,
      }
    : value;
}
export function previewChanges(before: object, after: object) {
  const previous = before as Record<string, unknown>;
  const next = after as Record<string, unknown>;
  return Object.keys(next)
    .filter(
      (key) => JSON.stringify(previous[key]) !== JSON.stringify(next[key]),
    )
    .map((field) => ({
      field,
      before: bounded(previous[field]),
      after: bounded(next[field]),
    }));
}
export function previewResourceCreate(type: string, data: object) {
  return {
    valid: true,
    executed: false,
    preview: {
      action: "create",
      type,
      changes: previewChanges({}, data),
      versionReserved: false,
      validation: "configuration_only",
    },
  };
}
export function previewResourceUpdate(
  type: string,
  before: object,
  patch: object,
  version: string,
) {
  return {
    valid: true,
    executed: false,
    version,
    preview: {
      action: "update",
      type,
      changes: previewChanges(before, patch),
      versionReserved: false,
      validation: "configuration_only",
    },
  };
}
