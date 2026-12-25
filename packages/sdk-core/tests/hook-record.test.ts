import type {
  CollectEventV1,
  CollectRecordV1,
} from "@insightflare/sdk-core/collect-batch-v1";
import {
  applyHookEdits,
  type HookRecord,
} from "@insightflare/sdk-core/hook-record";
import { describe, expect, it } from "vitest";

const event = (over: Partial<CollectEventV1> = {}): CollectEventV1 => ({
  kind: "event",
  name: "checkout",
  recordId: "r1",
  occurredAt: 1,
  identity: { kind: "standalone" },
  properties: { items: [1, 2] },
  context: { hostname: "example.com", pathname: "/a", title: "A" },
  ...over,
});
const apply = <T extends CollectRecordV1>(
  record: T,
  edit: (copy: any) => void,
) => {
  const copy = structuredClone(record);
  edit(copy);
  return applyHookEdits(record, copy);
};

describe("beforeSend edits", () => {
  it("accepts every wire record as a public hook record", () => {
    const seen: HookRecord = event() satisfies HookRecord;
    const other = (record: CollectRecordV1): HookRecord => record;
    expect(other(event())).toEqual(seen);
  });

  it("takes the title, name and properties of ordinary events", () => {
    expect(
      apply(event(), (r) => {
        r.name = "order";
        r.properties = { total: 5 };
        r.context.title = "T".repeat(2000);
      }),
    ).toEqual(
      event({
        name: "order",
        properties: { total: 5 },
        context: {
          hostname: "example.com",
          pathname: "/a",
          title: "T".repeat(1024),
        },
      }),
    );
    expect(apply(event(), (r) => delete r.context.title)).toBeDefined();
  });

  it("takes only the title of other records", () => {
    const pageview = {
      ...event(),
      kind: "pageview",
      visitId: "v",
      startedAt: 1,
    } as unknown as CollectRecordV1;
    expect(apply(pageview, (r) => (r.context.title = "B"))).toBeDefined();
    expect(apply(pageview, (r) => (r.visitId = "x"))).toBeUndefined();
  });

  it.each(["#404", "@purchase", "", " a", "a\n", "x".repeat(121), 5, null])(
    "refuses the event name %j",
    (name) => {
      expect(apply(event(), (r) => (r.name = name))).toBeUndefined();
    },
  );

  it("treats official and observed events as read-only", () => {
    const official = event({ name: "#404" });
    expect(apply(official, () => {})).toEqual(official);
    expect(apply(official, (r) => (r.name = "mine"))).toBeUndefined();
    expect(apply(official, (r) => (r.properties.x = 1))).toBeUndefined();
    const forwarded = event({ bridge: "dataLayer" });
    expect(apply(forwarded, (r) => (r.context.title = "B"))).toBeDefined();
    expect(apply(forwarded, (r) => (r.name = "mine"))).toBeUndefined();
    expect(apply(forwarded, (r) => (r.properties.items = []))).toBeUndefined();
    expect(apply(forwarded, (r) => delete r.bridge)).toBeUndefined();
  });

  it("ignores key order and undefined, but not other changes", () => {
    const record = event();
    const { context, ...rest } = record;
    expect(applyHookEdits(record, { context, ...rest })).toBeDefined();
    expect(
      applyHookEdits(record, { ...record, bridge: undefined }),
    ).toBeDefined();
    expect(apply(record, (r) => (r.occurredAt = 2))).toBeUndefined();
    expect(apply(record, (r) => (r.context.hash = "#x"))).toBeUndefined();
    expect(apply(record, (r) => (r.identity = null))).toBeUndefined();
  });
});
