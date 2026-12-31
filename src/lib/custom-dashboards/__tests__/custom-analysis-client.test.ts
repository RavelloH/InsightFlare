import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";

import {
  analysisHref,
  archiveCustomAnalysis,
  copyCustomAnalysis,
  createCustomAnalysis,
  customAnalysisDetailQueryOptions,
  customAnalysisListQueryOptions,
  type GuidedFields,
  officialAnalysisStatusQueryOptions,
  readCustomAnalysisCardBatch,
  readCustomAnalysisCatalog,
  readCustomAnalysisDraft,
  readGuidedFields,
  updateCustomAnalysis,
} from "@/lib/custom-dashboards/client/custom-analyses";
import { dashboardConfigV2Schema } from "@/lib/custom-dashboards/contract/config-v2";
import type { CanvasCardRead } from "@/lib/custom-dashboards/server/card-data";

const config = dashboardConfigV2Schema.parse({
  version: 2,
  defaults: {},
  layout: { baseColumns: 6, items: [] },
  cards: [],
});

const result: CanvasCardRead = {
  cardId: "first",
  status: "not_applicable",
  queriesExecuted: 0,
  queryLimit: 8,
  queries: [],
  datasets: [],
  referenceDatasets: [],
  transformIssues: [],
};

afterEach(() => {
  sessionStorage.clear();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("preserves resource scope, pagination and conflict information in the HTTP client", async () => {
  const data = { id: "a/b", name: "Stored" };
  const listing = { items: [data], canCreate: true };
  const status = { collection: "disabled", history: "present" };
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: listing }))
    .mockResolvedValueOnce(Response.json({ data }))
    .mockResolvedValueOnce(Response.json({ data: status }))
    .mockResolvedValueOnce(Response.json({ data }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ data }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ code: "conflict" }, { status: 409 }))
    .mockResolvedValueOnce(new Response("upstream error", { status: 502 }));
  vi.stubGlobal("fetch", fetchMock);
  const query = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  try {
    const list = customAnalysisListQueryOptions(
      "viewer",
      "site:a",
      "hello world",
      "next",
      "name",
    );
    expect(list.queryKey).not.toEqual(
      customAnalysisListQueryOptions(
        "other",
        "site:a",
        "hello world",
        "next",
        "name",
      ).queryKey,
    );
    await expect(query.fetchQuery(list)).resolves.toEqual(listing);
    await expect(
      query.fetchQuery(
        customAnalysisDetailQueryOptions("viewer", "site:a", data.id),
      ),
    ).resolves.toEqual(data);
    await expect(
      query.fetchQuery(
        officialAnalysisStatusQueryOptions("viewer", "site:a", "links"),
      ),
    ).resolves.toEqual(status);
    await createCustomAnalysis("site:a", { name: "Stored", config });
    await copyCustomAnalysis("site:a", data.id, "current", "Copy");
    await expect(
      updateCustomAnalysis("site:a", data.id, "stale", { name: "New" }),
    ).rejects.toMatchObject({ status: 409, code: "conflict" });
    await expect(
      archiveCustomAnalysis("site:a", data.id, "current"),
    ).rejects.toMatchObject({ status: 502, code: "request_failed" });
    expect(
      fetchMock.mock.calls.map(([url, init]) => [
        url,
        init?.method ?? "GET",
        new Headers(init?.headers).get("if-match"),
      ]),
    ).toEqual([
      [
        "/api/private/custom-analyses?siteId=site%3Aa&search=hello+world&sort=name&cursor=next",
        "GET",
        null,
      ],
      ["/api/private/custom-analyses/a%2Fb?siteId=site%3Aa", "GET", null],
      [
        "/api/private/custom-analyses/official/links?siteId=site%3Aa",
        "GET",
        null,
      ],
      ["/api/private/custom-analyses?siteId=site%3Aa", "POST", null],
      [
        "/api/private/custom-analyses/a%2Fb/copy?siteId=site%3Aa",
        "POST",
        '"current"',
      ],
      [
        "/api/private/custom-analyses/a%2Fb?siteId=site%3Aa",
        "PATCH",
        '"stale"',
      ],
      [
        "/api/private/custom-analyses/a%2Fb?siteId=site%3Aa",
        "DELETE",
        '"current"',
      ],
    ]);
  } finally {
    query.clear();
  }
});

it("passes selection and cancellation through draft, catalog and official card requests", async () => {
  const signal = new AbortController().signal;
  const item = { cardId: result.cardId, data: result };
  const catalog = [
    {
      entry: {
        eventKey: "custom:signup",
        status: "empty",
        fields: 0,
        truncated: false,
      },
      fields: [],
    },
  ];
  const onItem = vi.fn();
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: result }))
    .mockResolvedValueOnce(Response.json({ data: catalog }))
    .mockResolvedValueOnce(
      new Response(`${JSON.stringify(item)}\n{"done":true}\n`, {
        headers: { "content-type": "application/x-ndjson" },
      }),
    );
  vi.stubGlobal("fetch", fetchMock);
  const selection = {
    interval: "day" as const,
    filterDsl: "event.name = signup",
  };
  await expect(
    readCustomAnalysisDraft("site", "first", selection, config, signal),
  ).resolves.toEqual(result);
  await expect(
    readCustomAnalysisCatalog(
      "site",
      ["custom:signup"],
      {
        preset: "custom",
        from: 0,
        to: 86_400_000,
        interval: "day",
        timeZone: "UTC",
      },
      signal,
    ),
  ).resolves.toEqual(catalog);
  await expect(
    readCustomAnalysisCardBatch(
      "site",
      "links",
      ["first", "second"],
      selection,
      signal,
      onItem,
      { config, locale: "ja" },
    ),
  ).resolves.toEqual([item]);
  expect(onItem).toHaveBeenCalledExactlyOnceWith(item);
  const [draft, draftInit] = fetchMock.mock.calls[0]!;
  const [catalogUrl, catalogInit] = fetchMock.mock.calls[1]!;
  const [batchUrl, batchInit] = fetchMock.mock.calls[2]!;
  expect(draft).toBe(
    "/api/private/custom-analyses/preview?siteId=site&cardId=first",
  );
  expect(JSON.parse(String(draftInit?.body))).toEqual({ ...selection, config });
  expect(catalogUrl).toBe("/api/private/custom-analyses/catalog?siteId=site");
  expect(JSON.parse(String(catalogInit?.body))).toEqual({
    kind: "events",
    eventKeys: ["custom:signup"],
    timeRange: {
      kind: "absolute",
      from: "1970-01-01T00:00:00.000Z",
      to: "1970-01-02T00:00:00.000Z",
      timeZone: "UTC",
    },
  });
  expect(batchUrl).toBe(
    "/api/private/custom-analyses/official/links?siteId=site&configVersion=2&view=data-batch&cardId=first&interval=day&filterDsl=event.name+%3D+signup&cardId=second&locale=ja",
  );
  expect([draftInit?.signal, catalogInit?.signal, batchInit?.signal]).toEqual([
    signal,
    signal,
    signal,
  ]);
  expect(
    analysisHref(
      "/analyses/id",
      new URLSearchParams(
        "event=signup&official=links&detail=1&filter%5Bpage.path%5D=%2F&compare=previous",
      ),
      true,
    ),
  ).toBe("/analyses/id?filter[page.path]=%2F&compare=previous&edit=1");
});

it("saves and reloads tab-local Demo resources without contacting the server", async () => {
  vi.stubEnv("VITE_DEMO_MODE", "1");
  const network = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", network);
  const query = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  try {
    const siteId = "demo-site-project";
    const created = await createCustomAnalysis(siteId, {
      name: "Demo",
      config,
    });
    const updated = await updateCustomAnalysis(
      siteId,
      created.id,
      created.version,
      { name: "Changed" },
    );
    await expect(
      query.fetchQuery(
        customAnalysisDetailQueryOptions("viewer", siteId, created.id),
      ),
    ).resolves.toMatchObject({ name: "Changed", version: updated.version });
    const copy = await copyCustomAnalysis(
      siteId,
      created.id,
      updated.version,
      "Copy",
    );
    expect(copy.id).not.toBe(created.id);
    await expect(
      archiveCustomAnalysis(siteId, created.id, updated.version),
    ).resolves.toEqual({ id: created.id });
    await expect(
      query.fetchQuery(
        customAnalysisDetailQueryOptions("other", siteId, created.id),
      ),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      query.fetchQuery(customAnalysisListQueryOptions("viewer", siteId, "")),
    ).resolves.toMatchObject({ items: [{ id: copy.id }] });
    await expect(
      query.fetchQuery(
        officialAnalysisStatusQueryOptions("viewer", siteId, "links"),
      ),
    ).resolves.toEqual({ collection: "on", history: "present" });
    expect(network).not.toHaveBeenCalled();
  } finally {
    query.clear();
  }
});

const window = {
  preset: "custom" as const,
  from: 0,
  to: 86_400_000,
  interval: "day" as const,
  timeZone: "UTC",
};

/** The rows of one probe as the preview returns them. */
const probeRead = (rows: Record<string, unknown>[]) => ({
  ...result,
  status: "ok",
  queries: [
    {
      status: "ok",
      current: {
        rows: rows.map((row) => ({
          values: Object.fromEntries(
            Object.entries(row).map(([id, value]) => [
              id,
              value === null ? { kind: "missing" } : { kind: "value", value },
            ]),
          ),
        })),
      },
    },
  ],
});

/** A project whose event carries the given fields, values and probe rows. */
function guidedServer(
  fields: { path: string; valueType: string; events: number }[],
  values: Record<string, { items: object[]; hasMore?: boolean }>,
  probes: Record<string, object>,
) {
  const page = (items: object[], hasMore = false) =>
    Response.json({
      ok: true,
      data: {
        items,
        pagination: {
          limit: 40,
          returned: items.length,
          hasMore,
          nextCursor: hasMore ? "next" : null,
        },
      },
    });
  const asked: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input), "https://example.test");
      const cardId = url.searchParams.get("cardId");
      // An assembled card's id ends with its place.
      if (cardId)
        return Response.json({ data: probes[cardId.replace(/-\d+$/, "")] });
      const path = url.searchParams.get("fieldPath");
      if (!path) return page(fields);
      asked.push(path);
      return page(values[path]!.items, values[path]!.hasMore);
    }),
  );
  return asked;
}

const codes = [
  { value: "m", events: 3 },
  { value: "y", events: 1 },
];
const planFields = [
  { path: "/planCode", valueType: "string", events: 4 },
  { path: "/planName", valueType: "string", events: 4 },
  { path: "/amount", valueType: "number", events: 3 },
  { path: "/amount", valueType: "string", events: 1 },
  { path: "/email", valueType: "string", events: 4 },
  { path: "/note", valueType: "null", events: 4 },
];
const planValues = {
  "/planCode": { items: codes },
  "/planName": {
    items: [
      { value: "Monthly", events: 3 },
      { value: "Yearly", events: 1 },
    ],
  },
};

it("reads an event's fields with their values, and what its records carry", async () => {
  const asked = guidedServer(planFields, planValues, {
    sources: probeRead([
      { source: "browser", events: 3, visitors: 2, sessions: 0 },
      { source: "server", events: 1, visitors: 0, sessions: 0 },
    ]),
    pages: probeRead([{ page: "", events: 4 }]),
    "pair-0": probeRead([
      { first: "m", second: "Monthly", events: 3 },
      { first: "y", second: "Yearly", events: 1 },
    ]),
  });
  const { fields, context, more } = await readGuidedFields(
    "site",
    "custom:signup",
    window,
    new AbortController().signal,
  );
  // Personal text is never read, and a field with two types has no values.
  expect(asked.sort()).toEqual(["/planCode", "/planName"]);
  expect(fields).toMatchObject([
    { path: "/planCode", values: codes, moreValues: false },
    { path: "/planName", valueType: "string", events: 4 },
    { path: "/amount", mixed: true, events: 3, values: [] },
    { path: "/email", values: [] },
  ]);
  expect(more).toBe(0);
  expect(context).toEqual({
    visitors: "some",
    sessions: "none",
    pages: false,
    twins: [["/planCode", "/planName"]],
  });
});

it("lists every field of a wide event, and reads the rest when asked", async () => {
  const names = Array.from(
    { length: 46 },
    (_, index) => `/m${String(index).padStart(2, "0")}`,
  );
  const asked = guidedServer(
    names.map((path, index) => ({
      path,
      valueType: "number",
      events: 99 - index,
    })),
    Object.fromEntries(names.map((path) => [path, { items: codes }])),
    {
      sources: probeRead([]),
      pages: probeRead([]),
      ...Object.fromEntries(
        Array.from({ length: 8 }, (_, index) => [
          `pair-${index}`,
          probeRead([]),
        ]),
      ),
    },
  );
  const read = (limit?: number, known?: GuidedFields["fields"]) =>
    readGuidedFields(
      "site",
      "custom:wide",
      window,
      new AbortController().signal,
      limit,
      known,
    );
  const first = await read();
  expect(first).toMatchObject({ more: 6, open: false });
  const { fields } = first;
  expect(fields.map(({ path }) => path)).toEqual(names.slice(0, 40));
  expect(asked).toHaveLength(40);
  const all = await read(80, fields);
  expect(all).toMatchObject({ more: 0 });
  expect(all.fields.map(({ path }) => path)).toEqual(names);
  // Only the new ones were read.
  expect(asked.slice(40).sort()).toEqual(names.slice(40));
  // One recorded with another type since then is not taken as it was.
  asked.length = 0;
  const [changed, ...others] = fields;
  const again = await read(40, [
    { ...changed!, valueType: "string" },
    ...others,
  ]);
  expect(asked).toEqual(["/m00"]);
  expect(again.fields[0]).toMatchObject({ valueType: "number" });
});

it("never takes a failed read of an event for an empty one", async () => {
  const probes = {
    sources: probeRead([]),
    pages: probeRead([]),
    "pair-0": probeRead([]),
  };
  const signal = new AbortController().signal;
  guidedServer(planFields, planValues, {
    ...probes,
    pages: { ...result, status: "ok", queries: [{ status: "error" }] },
  });
  await expect(
    readGuidedFields("site", "custom:signup", window, signal),
  ).rejects.toMatchObject({ status: 502, code: "request_failed" });
  // Without any row, nothing says that identities or pages are missing.
  guidedServer(planFields, planValues, probes);
  await expect(
    readGuidedFields("site", "custom:signup", window, signal),
  ).resolves.toMatchObject({
    context: { visitors: "all", sessions: "all", pages: true, twins: [] },
  });
});
