// @vitest-environment node
import {
  COLLECT_BATCH_LIMITS,
  type CollectBatchV1,
  type CollectRecordV1,
  validateCollectBatchV1,
} from "@insightflare/sdk-core/collect-batch-v1";
import { describe, expect, it } from "vitest";

const now = 1_797_323_400_000;
const context = { hostname: "example.test", pathname: "/pricing" };
const common = { occurredAt: now, context };
export const collectBatchFixture: CollectBatchV1 = {
  version: 1,
  siteId: "site-a",
  collectToken: "fixture-token",
  records: [
    {
      ...common,
      kind: "event",
      recordId: "e1",
      name: "signup",
      properties: {
        score: 2,
        flag: true,
        empty: null,
        nested: { plan: "pro" },
      },
      identity: { kind: "standalone", visitorId: "visitor-a", userId: null },
    },
    {
      ...common,
      kind: "pageview",
      recordId: "pv1",
      visitId: "visit-a",
      startedAt: now,
      visitorId: "visitor-a",
      navigation: "initial",
    },
    {
      ...common,
      kind: "event",
      recordId: "e2",
      name: "purchase",
      properties: { amount: 5 },
      identity: { kind: "visit", visitId: "visit-a" },
    },
    {
      ...common,
      kind: "visibility",
      recordId: "v1",
      visitId: "visit-a",
      revision: 1,
      state: "hidden",
    },
    {
      ...common,
      kind: "identify",
      recordId: "i1",
      visitId: "visit-a",
      revision: 1,
      userId: "user-a",
    },
    {
      ...common,
      kind: "performance",
      recordId: "p1",
      visitId: "visit-a",
      revision: 1,
      metrics: { ttfb: 120, fcp: 300, lcp: 800, cls: 0, inp: null },
    },
    {
      ...common,
      kind: "leave",
      recordId: "l1",
      visitId: "visit-a",
      revision: 2,
      reason: "pagehide",
      durationMs: 123,
    },
  ],
};
const batch = (records: unknown[]) => ({ ...collectBatchFixture, records });
describe("shared browser CollectBatchV1 contract", () => {
  it("accepts mixed capture snapshots without deriving a second event ID", () => {
    const result = validateCollectBatchV1(collectBatchFixture, now);
    expect(result).toEqual({ ok: true, batch: collectBatchFixture });
    expect(
      validateCollectBatchV1(
        JSON.parse(JSON.stringify(collectBatchFixture)),
        now,
      ),
    ).toEqual(result);
  });
  it.each([
    ["#copy", { elementKey: "sample", method: "native" }],
    ["#form_start", { formKey: "sample", trigger: "input" }],
    [
      "#form_submit",
      { formKey: "sample", outcome: "attempt", method: "native" },
    ],
  ])(
    "keeps projected %s linked to Visit or anonymous standalone only",
    (name, properties) => {
      const observation = {
        ...collectBatchFixture.records[0],
        name,
        properties,
        context: {
          hostname: "example.test",
          pathname: "/__insightflare_path_withheld__",
        },
      };
      for (const identity of [
        { kind: "standalone" },
        { kind: "visit", visitId: "visit-a" },
      ]) {
        expect(
          validateCollectBatchV1(batch([{ ...observation, identity }]), now).ok,
        ).toBe(true);
      }
      for (const key of ["userId", "visitorId", "sessionId"]) {
        expect(
          validateCollectBatchV1(
            batch([
              {
                ...observation,
                identity: { kind: "standalone", [key]: "caller-id" },
              },
            ]),
            now,
          ).ok,
        ).toBe(false);
      }
    },
  );
  it("constrains Form Field to Visit association or anonymous standalone", () => {
    const observation = {
      ...collectBatchFixture.records[0],
      name: "#form_field",
      properties: {
        formKey: "sample",
        fieldKey: "topic",
        fieldType: "text",
        interactionCount: 1,
        changed: false,
      },
      context: {
        hostname: "example.test",
        pathname: "/__insightflare_path_withheld__",
      },
    };
    for (const identity of [
      { kind: "standalone" },
      { kind: "visit", visitId: "visit-a" },
    ]) {
      expect(
        validateCollectBatchV1(batch([{ ...observation, identity }]), now).ok,
      ).toBe(true);
    }
    for (const key of ["userId", "visitorId", "sessionId"]) {
      expect(
        validateCollectBatchV1(
          batch([
            {
              ...observation,
              identity: { kind: "standalone", [key]: "caller-id" },
            },
          ]),
          now,
        ).ok,
      ).toBe(false);
    }
  });
  it.each(["#outbound_click", "outbound_click"])(
    "accepts authorized outbound observation %s with a matching hostname",
    (name) => {
      const event = collectBatchFixture.records[0];
      const result = validateCollectBatchV1(
        batch([
          {
            ...event,
            name,
            properties: {
              url: "https://example.net/path",
              domain: "example.net",
            },
          },
        ]),
        now,
      );
      expect(result.ok).toBe(true);
    },
  );
  it("validates the entire batch and rejects reserved names, forged source, dual identities, duplicate ID and invalid revision", () => {
    const event = collectBatchFixture.records[0] as Extract<
      CollectRecordV1,
      { kind: "event" }
    >;
    const result = validateCollectBatchV1(
      batch([
        event,
        { ...event, name: "@purchase" },
        { ...event, recordId: "e3", name: "#outbound_click" },
        { ...event, recordId: "e4", source: "server", systemId: -1 },
        {
          ...event,
          recordId: "e5",
          identity: { kind: "visit", visitId: "v", visitorId: "x" },
        },
        { ...collectBatchFixture.records[3], revision: 0 },
      ]),
      now,
    );
    expect(result).toMatchObject({
      ok: false,
      error: {
        status: 422,
        code: "invalid_records",
        issues: expect.arrayContaining([
          { index: 1, field: "recordId", code: "duplicate_record_id" },
          { index: 1, field: "name", code: "reserved_event_name" },
          { index: 2, field: "properties", code: "invalid_properties" },
          { index: 3, field: "record", code: "unknown_field" },
          { index: 4, field: "identity", code: "invalid_field" },
          { index: 5, field: "revision", code: "invalid_field" },
        ]),
      },
    });
  });
  it("rejects invalid clock, malformed origins/context and incomplete performance snapshot", () => {
    expect(
      validateCollectBatchV1(
        batch([
          {
            ...collectBatchFixture.records[0],
            occurredAt: now - COLLECT_BATCH_LIMITS.maxPastMs - 1,
          },
          {
            ...collectBatchFixture.records[1],
            context: { hostname: "user@evil.test", pathname: "/" },
          },
          { ...collectBatchFixture.records[5], metrics: { lcp: 0 } },
        ]),
        now,
      ),
    ).toMatchObject({
      ok: false,
      error: {
        status: 422,
        issues: expect.arrayContaining([
          { index: 0, field: "occurredAt", code: "invalid_time" },
          { index: 1, field: "context", code: "invalid_field" },
          { index: 2, field: "metrics", code: "invalid_field" },
        ]),
      },
    });
  });
  it("distinguishes invalid envelope/token/size and bounds properties", () => {
    expect(
      validateCollectBatchV1({ ...collectBatchFixture, version: 2 }),
    ).toMatchObject({
      ok: false,
      error: { status: 400, code: "unsupported_version" },
    });
    expect(
      validateCollectBatchV1({ ...collectBatchFixture, collectToken: "" }),
    ).toMatchObject({
      ok: false,
      error: { status: 401, code: "invalid_collect_token" },
    });
    expect(
      validateCollectBatchV1(
        batch(
          Array.from({ length: 21 }, (_, i) => ({
            ...collectBatchFixture.records[0],
            recordId: String(i),
          })),
        ),
      ),
    ).toMatchObject({
      ok: false,
      error: { status: 413, code: "batch_too_large" },
    });
    expect(
      validateCollectBatchV1(
        batch([
          {
            ...collectBatchFixture.records[0],
            properties: { bad: "a".repeat(501) },
          },
        ]),
      ),
    ).toMatchObject({ ok: false, error: { status: 422 } });
  });
  it("rejects malformed typed record fields with exact indexed issues", () => {
    const [event, page, , visibility, identify, , leave] =
      collectBatchFixture.records;
    expect(
      validateCollectBatchV1(
        batch([
          { ...event, kind: "different" },
          {
            ...page,
            startedAt: now + 1,
            visitorId: {},
            userId: "",
            userName: 42,
            previousVisitId: "visit-a",
            navigation: "somewhere",
          },
          { ...visibility, state: "unknown" },
          { ...identify, visitId: "", userId: 1, userName: {} },
          { ...leave, reason: "unknown", durationMs: "long" },
        ]),
        now,
      ),
    ).toEqual({
      ok: false,
      error: {
        status: 422,
        code: "invalid_records",
        issues: [
          { index: 0, field: "kind", code: "invalid_field" },
          { index: 1, field: "startedAt", code: "invalid_time" },
          { index: 1, field: "visitorId", code: "invalid_field" },
          { index: 1, field: "userId", code: "invalid_field" },
          { index: 1, field: "userName", code: "invalid_field" },
          { index: 1, field: "previousVisitId", code: "invalid_field" },
          { index: 1, field: "navigation", code: "invalid_field" },
          { index: 2, field: "state", code: "invalid_field" },
          { index: 3, field: "visitId", code: "invalid_field" },
          { index: 3, field: "userId", code: "invalid_field" },
          { index: 3, field: "userName", code: "invalid_field" },
          { index: 4, field: "reason", code: "invalid_field" },
          { index: 4, field: "durationMs", code: "invalid_field" },
        ],
      },
    });
  });

  it("enforces the final batch byte budget after valid individual records", () => {
    const event = {
      ...collectBatchFixture.records[0],
      properties: {
        strings: Array.from({ length: 12 }, () => "字".repeat(200)),
      },
    };
    const one = batch([event]);
    expect(validateCollectBatchV1(one, now)).toEqual({ ok: true, batch: one });
    const oversized = batch(
      Array.from({ length: 8 }, (_, index) => ({
        ...event,
        recordId: `many-${index}`,
      })),
    );
    expect(validateCollectBatchV1(oversized, now)).toEqual({
      ok: false,
      error: { status: 413, code: "batch_too_large" },
    });
  });

  it.each([
    null,
    { ...collectBatchFixture, records: {} },
    { ...collectBatchFixture, records: [] },
  ])("rejects malformed or empty envelopes", (input) => {
    expect(validateCollectBatchV1(input, now)).toEqual({
      ok: false,
      error: { status: 400, code: "invalid_envelope" },
    });
  });

  it("supports standalone identity without automatically requiring or creating Visit", () => {
    expect(
      validateCollectBatchV1(
        batch([
          {
            ...collectBatchFixture.records[0],
            identity: { kind: "standalone" },
          },
        ]),
      ),
    ).toMatchObject({ ok: true });
    expect(
      validateCollectBatchV1(
        batch([
          {
            ...collectBatchFixture.records[0],
            identity: { kind: "standalone", visitId: "v" },
          },
        ]),
      ),
    ).toMatchObject({ ok: false, error: { status: 422 } });
  });
});

it("validates bounded UA client hints without trusting extra fields", () => {
  const batch = structuredClone(collectBatchFixture);
  const record = batch.records[0];
  record.context = {
    ...record.context,
    uaClientHints: {
      brands: [{ brand: "Chromium", version: "156" }],
      fullVersionList: [{ brand: "Chromium", version: "156.0.1.0" }],
      platform: "Windows",
      platformVersion: "19.0.0",
      mobile: false,
      formFactors: ["Desktop"],
    },
  };
  expect(validateCollectBatchV1(batch, now).ok).toBe(true);
  const oversized = structuredClone(batch);
  oversized.records[0].context.uaClientHints!.model = "x".repeat(121);
  const unknown = structuredClone(batch);
  Object.assign(unknown.records[0].context.uaClientHints!, {
    fingerprint: "no",
  });
  for (const input of [oversized, unknown]) {
    expect(validateCollectBatchV1(input, now)).toMatchObject({
      ok: false,
      error: { status: 422, issues: [{ index: 0, field: "context" }] },
    });
  }
});
