/** What one record of an event looks like, for its reader to recognise what
 * the event was meant to say. Nothing personal is left in it. */
import type { GuidedField } from "./guided";

/** A record without what is personal, or put together from single fields. */
export interface EventExample {
  readonly value: unknown;
  /** Something personal was taken out of it. */
  readonly masked: boolean;
  /** It is longer than what is shown. */
  readonly cut: boolean;
}

/** Stands in place of what is not shown. */
export const MASK = "•••";

export const EXAMPLE_LIMITS = {
  examples: 3,
  bytes: 8192,
  depth: 6,
  keys: 40,
  items: 5,
  text: 200,
  name: 120,
} as const;

const PERSONAL = [
  // An email address, from the letter before its sign: what comes sooner
  // would be gone through once more for every letter of it
  /[^\s@"'<>]@[^\s@"'<>]{1,255}\.[^\s@"'<>]/,
  // A Chinese mobile number, or any other one with its country
  /(^|\D)1[3-9]\d{9}(\D|$)/,
  /(^|[^\w+])\+\d[\d\s().-]{6,}\d/,
  // A Chinese identity card
  /(^|[^\dA-Za-z])\d{17}[\dXx]($|[^\dA-Za-z])/,
  // Signed tokens, keys of known services, and what follows "Bearer"
  /\beyJ[\w-]+\.[\w-]+\./,
  /\b(sk|pk|rk|ghp|gho|ghs|xox[abprs]|glpat|whsec)[-_][\w-]{8,}/i,
  /\bAKIA[A-Z\d]{12,}/,
  /\bbearer\s+\S{8,}/i,
  /-----BEGIN /,
] as const;
/** A card is written in fours; digits alone may as well number an order. */
const CARD = /\d{4}([ -])\d{4}\1\d{4}\1\d{1,7}/g;
const NETWORK = /(^|[^\d.])(\d{1,3}\.){3}\d{1,3}($|[^\d.])/;
/** Letters and digits in one long piece say nothing to a reader. */
const opaque = (text: string) =>
  (text.match(/[\w+/=-]{40,}/g) ?? []).some(
    (piece) => /\d/.test(piece) && /[A-Za-z]/.test(piece),
  );
/** Nobody looks through more of a text than this, and neither is done here. */
const LOOKED_AT = 4096;

const checksOut = (text: string) =>
  [...text.replace(/\D/g, "")].reverse().reduce((total, digit, index) => {
    const value = Number(digit) * (index % 2 ? 2 : 1);
    return total + (value > 9 ? value - 9 : value);
  }, 0) %
    10 ===
  0;

/** Whether a text is about a person, or opens something, by what it says. One
 * that is too long to tell is taken for that. */
export const personalText = (text: string) =>
  text.length > LOOKED_AT ||
  PERSONAL.some((pattern) => pattern.test(text)) ||
  (text.match(CARD) ?? []).some(checksOut);

/** The same of a number, which may be that of a phone or of a person. */
export const personalNumber = (value: number) =>
  [PERSONAL[1], PERSONAL[3]].some((pattern) => pattern.test(String(value)));

/** What tells a reader nothing, or too much, without being about a person. */
const unsaid = (text: string) => NETWORK.test(text) || opaque(text);

/** An address without what a visitor carried in it. */
const plainAddress = (text: string) =>
  /^([a-z][a-z\d+.-]*:\/\/|\/)/i.test(text)
    ? text
        .replace(/^([a-z][a-z\d+.-]*:\/\/)[^/?#@]*@/i, `$1${MASK}@`)
        .replace(/[?#].+$/s, (rest) => rest[0]! + MASK)
    : text;

const shortened = (text: string) => {
  const letters = Array.from(text);
  return letters.length > EXAMPLE_LIMITS.text
    ? letters.slice(0, EXAMPLE_LIMITS.text).join("") + "…"
    : text;
};

const sizeOf = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).length + 2;

function recordOf(payload: string | null): object | null {
  try {
    const raw: unknown = JSON.parse(payload ?? "null");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
  } catch {
    return null;
  }
}

const inside = (path: string, key: string) =>
  `${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;

/** The fields that hold something personal in any of the records, wherever in
 * them, and however little of them is shown. */
export function personalPaths(
  payloads: readonly (string | null)[],
): ReadonlySet<string> {
  const found = new Set<string>();
  const left = payloads.map((payload): [string, unknown] => [
    "",
    recordOf(payload),
  ]);
  for (let next = left.pop(); next; next = left.pop()) {
    const [path, value] = next;
    if (Array.isArray(value))
      for (const item of value) left.push([`${path}/*`, item]);
    else if (value && typeof value === "object")
      for (const [key, item] of Object.entries(value))
        left.push([inside(path, key), item]);
    else if (
      typeof value === "string"
        ? personalText(value.slice(0, LOOKED_AT))
        : typeof value === "number" && personalNumber(value)
    )
      found.add(path);
  }
  return found;
}

/**
 * One record as it may be shown. Every value is looked at by itself, so that
 * one that most records fill in harmlessly is still hidden here. Null where the
 * payload is no object.
 */
export function maskedExample(
  payload: string,
  /** Whether a field is personal by its name, for what it holds here. */
  sensitive: (path: string, value: unknown) => boolean,
): EventExample | null {
  const raw = recordOf(payload);
  if (!raw) return null;
  let masked = false;
  let cut = false;
  let left: number = EXAMPLE_LIMITS.bytes;
  const mask = () => {
    masked = true;
    return MASK;
  };
  /** Whether there is room for this much more. */
  const fits = (value: unknown) => {
    left -= sizeOf(value);
    if (left < 0) cut = true;
    return left >= 0;
  };
  const shown = <T>(list: readonly T[], most: number) => {
    if (list.length > most) cut = true;
    return list.slice(0, most);
  };
  /** One value, or nothing where there is no more room. */
  const show = (
    value: unknown,
    path: string,
    depth: number,
  ): { readonly value: unknown } | null => {
    if (value && typeof value === "object") {
      if (depth >= EXAMPLE_LIMITS.depth) {
        cut = true;
        return { value: "…" };
      }
      if (!fits("")) return null;
      if (Array.isArray(value)) {
        const items: unknown[] = [];
        for (const item of shown(value, EXAMPLE_LIMITS.items)) {
          const next = show(item, `${path}/*`, depth + 1);
          if (!next) break;
          items.push(next.value);
        }
        return { value: items };
      }
      const entries = new Map<string, unknown>();
      for (const [key, item] of shown(
        Object.entries(value),
        EXAMPLE_LIMITS.keys,
      )) {
        const inner = inside(path, key);
        const hidden = personalText(key) || unsaid(key);
        const long = !hidden && key.length > EXAMPLE_LIMITS.name;
        if (long) cut = true;
        const short = hidden
          ? mask()
          : long
            ? key.slice(0, EXAMPLE_LIMITS.name) + "…"
            : key;
        // Two that look alike now are still two.
        let name = short;
        for (let nth = 2; entries.has(name); nth++) name = `${short} (${nth})`;
        if (!fits(name)) break;
        const next = sensitive(inner, item)
          ? { value: mask() }
          : show(item, inner, depth + 1);
        if (!next) break;
        entries.set(name, next.value);
      }
      // Defines each key, "__proto__" as well, and never sets one.
      return { value: Object.fromEntries(entries) };
    }
    let plain = value;
    if (typeof value === "number" && personalNumber(value)) plain = mask();
    if (typeof value === "string") {
      // The rest is not shown, whatever it says.
      const text = value.slice(0, LOOKED_AT);
      if (personalText(text) || unsaid(text)) plain = mask();
      else {
        const address = plainAddress(text);
        if (address !== text) masked = true;
        plain = shortened(address);
        if (plain !== address) cut = true;
      }
    }
    return fits(plain) ? { value: plain } : null;
  };
  const example = show(raw, "", 0)!;
  return { value: example.value, masked, cut };
}

/** The fields that a record has, whatever they hold. */
const outline = (value: unknown, path = ""): string =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.entries(value)
        .map(([key, item]) => outline(item, `${path}/${key}`))
        .sort()
        .join("\n")
    : `${path}:${value === null ? "null" : Array.isArray(value) ? "list" : typeof value}`;

/** The first records that differ in their fields. */
export function maskedExamples(
  payloads: readonly (string | null)[],
  sensitive: (path: string, value: unknown) => boolean,
): EventExample[] {
  const seen = new Map<string, EventExample>();
  for (const payload of payloads) {
    if (seen.size === EXAMPLE_LIMITS.examples) break;
    const example = payload === null ? null : maskedExample(payload, sensitive);
    const fields = example && outline(example.value);
    if (example && !seen.has(fields!)) seen.set(fields!, example);
  }
  return [...seen.values()];
}

/** What is written where a field has no one value to show. */
export interface StructureWords {
  readonly mixed: string;
  readonly unread: string;
}

/**
 * The fields of an event in their places, each with its most frequent value.
 * These come from different records, so that this is never one of them.
 */
export function exampleStructure(
  fields: readonly GuidedField[],
  words: StructureWords,
): EventExample {
  type Node = Map<string, { readonly leaf: unknown } | Node>;
  const root: Node = new Map();
  let masked = false;
  let cut = fields.length > EXAMPLE_LIMITS.keys;
  const leafOf = (field: GuidedField) => {
    if (field.mixed) return words.mixed;
    const found = field.values.find(({ value }) => value !== null);
    if (!found) {
      masked = true;
      return words.unread;
    }
    return typeof found.value === "string"
      ? shortened(plainAddress(found.value))
      : found.value;
  };
  for (const field of fields.slice(0, EXAMPLE_LIMITS.keys)) {
    const keys = field.path
      .split("/")
      .slice(1)
      .map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
    const list = keys.indexOf("*");
    const place = list < 0 ? keys : keys.slice(0, list);
    const last = place.at(-1);
    if (last === undefined || place.length > EXAMPLE_LIMITS.depth) {
      cut = true;
      continue;
    }
    let node: Node | undefined = root;
    for (const key of place.slice(0, -1)) {
      const next: Node | { readonly leaf: unknown } =
        node.get(key) ?? new Map();
      // Elsewhere the same field holds a value of its own.
      if (!(next instanceof Map)) {
        node = undefined;
        break;
      }
      node.set(key, next);
      node = next;
    }
    // What a list holds is not known as one, so it is only said to be there.
    if (node && !node.has(last))
      node.set(last, { leaf: list < 0 ? leafOf(field) : [] });
  }
  const write = (node: Node): unknown =>
    Object.fromEntries(
      [...node].map(([key, entry]) => [
        key,
        entry instanceof Map ? write(entry) : entry.leaf,
      ]),
    );
  return { value: write(root), masked, cut };
}
