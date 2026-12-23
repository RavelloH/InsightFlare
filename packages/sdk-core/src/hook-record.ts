/**
 * What a `beforeSend` hook sees and may edit. This public contract is separate
 * from the wire format, so the format can change without breaking page code.
 */
type HookJson =
  null | boolean | number | string | HookJson[] | { [key: string]: HookJson };

export interface HookContext {
  readonly hostname: string;
  readonly pathname: string;
  readonly query?: string;
  readonly hash?: string;
  readonly referrerUrl?: string;
  readonly language?: string;
  readonly timezone?: string;
  /** Editable, except on events recorded by an observation plugin. */
  title?: string;
}

interface HookBase {
  readonly recordId: string;
  readonly occurredAt: number;
  readonly context: HookContext;
}

export interface HookEventRecord extends HookBase {
  readonly kind: "event";
  /** Your own events can be renamed. Names starting with # or @ are reserved. */
  name: string;
  /** Editable on your own events only. */
  properties: { [key: string]: HookJson };
}

export interface HookPageviewRecord extends HookBase {
  readonly kind: "pageview";
  readonly visitId: string;
  readonly navigation?: "initial" | "route" | "restore";
}

export interface HookVisitRecord extends HookBase {
  readonly kind: "visibility" | "leave" | "identify" | "performance";
  readonly visitId: string;
}

export type HookRecord = HookEventRecord | HookPageviewRecord | HookVisitRecord;

type Editable = {
  kind: string;
  name?: string;
  properties?: unknown;
  context: { title?: string };
};

/** Missing and undefined are the same; key order does not matter. */
function same(a: unknown, b: unknown): boolean {
  return (
    a === b ||
    (!!a &&
      !!b &&
      typeof a == "object" &&
      typeof b == "object" &&
      Object.keys({ ...a, ...b }).every((key) =>
        same(
          (a as Record<string, unknown>)[key],
          (b as Record<string, unknown>)[key],
        ),
      ))
  );
}

/**
 * Take the permitted edits from `result`, a JSON copy the hook can no longer
 * reach. Returns undefined, so the record is dropped, if anything else changed:
 * sending the original could send what the page tried to remove.
 */
export function applyHookEdits<T extends Editable>(
  record: T,
  result: T,
  /** The record comes from an observation plugin: veto only. */
  locked: boolean,
): T | undefined {
  const edited = { ...result, context: { ...result.context } };
  if (!locked) {
    edited.context.title = record.context.title;
    if (record.kind == "event" && !/^[#@]/.test(record.name!)) {
      const name = result.name;
      if (
        name !== record.name &&
        (typeof name != "string" ||
          !name ||
          name.length > 120 ||
          name.trim() !== name ||
          /^[#@]|\p{Cc}/u.test(name))
      )
        return;
      edited.name = record.name;
      edited.properties = record.properties;
    }
  }
  if (!same(record, edited)) return;
  result.context.title = result.context.title?.slice(0, 1024);
  return result;
}
