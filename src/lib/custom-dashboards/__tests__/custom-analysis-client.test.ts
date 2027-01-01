import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";

import {
  analysisHref,
  archiveCustomAnalysis,
  copyCustomAnalysis,
  createCustomAnalysis,
  customAnalysisDetailQueryOptions,
  customAnalysisListQueryOptions,
  officialAnalysisStatusQueryOptions,
  readCustomAnalysisCardBatch,
  readCustomAnalysisCatalog,
  readCustomAnalysisDraft,
  readGuidedFields,
  saveEventMeaning,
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

it("keeps more answers than one request takes", async () => {
  const sizes: number[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (_url, init) => {
      sizes.push(Object.keys(JSON.parse(String(init?.body)).change).length);
      return Response.json({ data: { object: sizes.length } });
    }),
  );
  const change = Object.fromEntries(
    Array.from({ length: 65 }, (_, at) => [`tests:/t${at}`, null]),
  );
  await expect(saveEventMeaning("site-a", "custom:x", change)).resolves.toEqual(
    { object: 2 },
  );
  expect(sizes).toEqual([64, 1]);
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

it("reads all of an event's fields in one request", async () => {
  const data = {
    fields: [
      {
        path: "/plan",
        valueType: "string",
        events: 4,
        values: [{ value: "pro", events: 4 }],
        moreValues: false,
      },
    ],
    context: { visitors: "all", sessions: "none", pages: true, twins: [] },
    open: false,
  };
  const requests: { url: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body)),
      });
      return requests.length === 1
        ? Response.json({ data })
        : Response.json(
            { ok: false, code: "data_unavailable" },
            { status: 503 },
          );
    }),
  );
  const read = () =>
    readGuidedFields(
      "site a",
      "custom:signup",
      window,
      new AbortController().signal,
    );
  await expect(read()).resolves.toEqual(data);
  expect(requests).toEqual([
    {
      url: "/api/private/custom-analyses/fields?siteId=site%20a",
      body: {
        eventKey: "custom:signup",
        timeRange: {
          kind: "absolute",
          from: "1970-01-01T00:00:00.000Z",
          to: "1970-01-02T00:00:00.000Z",
          timeZone: "UTC",
        },
      },
    },
  ]);
  // A failed read is never taken for an event without fields.
  await expect(read()).rejects.toMatchObject({
    status: 503,
    code: "data_unavailable",
  });
});
