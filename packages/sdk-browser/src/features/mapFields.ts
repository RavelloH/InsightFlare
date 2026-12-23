import type { MappingField } from "@insightflare/sdk-config/data-layer";
export function projectFields(input: object, fields: MappingField[]) {
  const properties: Record<string, string | number | boolean> = {};
  try {
    for (const f of fields) {
      const v = Object.getOwnPropertyDescriptor(input, f.from)?.value;
      if (
        (f.type === "enum" && typeof v === "string" && f.values.includes(v)) ||
        (f.type === "boolean" && typeof v === "boolean") ||
        (f.type === "count" &&
          typeof v === "number" &&
          Number.isSafeInteger(v) &&
          v >= 0 &&
          v <= f.max)
      )
        properties[f.to] = v;
    }
  } catch {
    return;
  }
  return properties;
}
