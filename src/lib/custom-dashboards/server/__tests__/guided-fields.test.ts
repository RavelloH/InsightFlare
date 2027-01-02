// @vitest-environment node
import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  BUSINESS,
  type BusinessRow,
  fieldsOf,
  recordEvents,
} from "@/lib/custom-dashboards/presets/__tests__/business-events";
import {
  openPresetDatabase,
  REPORT,
} from "@/lib/custom-dashboards/presets/__tests__/real-data";
import type { GuidedField } from "@/lib/custom-dashboards/presets/guided";
import { readGuidedAnalysisFields } from "@/lib/custom-dashboards/server/guided-fields";
import {
  createQueryTime,
  EMPTY_FILTER_DOCUMENT,
  siteQueryContext,
} from "@/lib/edge/analytics/contract";
import { mapEventFieldValue } from "@/lib/edge/analytics/providers/d1/internal/core";
import { pointerOfFullKey } from "@/lib/edge/analytics/providers/d1/internal/events-field-samples";
import {
  queryEventFieldsFromD1,
  queryEventFieldValuesPageFromD1,
} from "@/lib/edge/analytics/providers/d1/internal/events-fields";
import type { Env } from "@/lib/edge/types";

let db: DatabaseSync;
let env: Env;
let statements: string[];
let refuse: ((sql: string) => boolean) | undefined;

beforeEach(() => {
  ({ db, env } = openPresetDatabase());
  statements = [];
  refuse = undefined;
  const { DB } = env;
  const prepare = DB.prepare.bind(DB);
  DB.prepare = (sql) => {
    statements.push(sql);
    if (refuse?.(sql)) throw new Error("D1_ERROR: refused");
    return prepare(sql);
  };
});
afterEach(() => db.close());

const window = { ...REPORT, timeZone: "UTC" };
const time = createQueryTime(REPORT.from, REPORT.to, "UTC", REPORT.to);
const signal = new AbortController().signal;
const read = (
  name: string,
  authority = siteQueryContext("site-a", "private-dashboard"),
) => readGuidedAnalysisFields(env, authority, "custom:" + name, time, signal);

async function readFields(name: string) {
  const result = await read(name);
  if (!result.ok) throw new Error(result.code);
  return result.data;
}

const byPath = (fields: readonly GuidedField[]) =>
  Object.fromEntries(
    fields.map(({ path, valueType, values, ...field }) => [
      path,
      {
        ...field,
        ...(field.mixed ? {} : { valueType }),
        values: Object.fromEntries(
          values.map(({ value, events }) => [String(value), events]),
        ),
      },
    ]),
  );

/** What reading the catalog and then every field by itself answers. */
async function readOneByOne(name: string) {
  const range = {
    startMs: window.from,
    endExclusiveMs: window.to,
    nowMs: window.to,
    timeZone: "UTC",
  };
  const rows = await queryEventFieldsFromD1(
    env,
    "site-a",
    range,
    EMPTY_FILTER_DOCUMENT,
    name,
    200,
    { forceRaw: true },
  );
  const types = ["null", "string", "number", "boolean"];
  return Promise.all(
    rows
      .filter(({ valueType }) => valueType > 0)
      .map(async ({ path, valueType, events }) => {
        const page = await queryEventFieldValuesPageFromD1(
          env,
          "site-a",
          range,
          EMPTY_FILTER_DOCUMENT,
          name,
          path,
          types[valueType]!,
          20,
        );
        return {
          path,
          valueType: types[valueType],
          events,
          values: page.items.map(mapEventFieldValue).map((item) => ({
            value: item.value,
            events: item.events,
          })),
          moreValues: page.pagination.hasMore,
        };
      }),
  );
}

describe("reading an event for the generator", () => {
  it.each(Object.entries(BUSINESS))(
    "lists the fields and values of %s events as they were recorded",
    async (name, rows: readonly BusinessRow[]) => {
      recordEvents(db, name, rows);
      const { fields, context, open } = await readFields(name);
      expect(byPath(fields)).toEqual(byPath(fieldsOf(rows)));
      expect(context).toMatchObject({ visitors: "none", sessions: "none" });
      expect(open).toBe(false);
    },
  );

  it("holds back a field that one record shows to be personal", async () => {
    // Twenty harmless values are more frequent than the last one.
    recordEvents(db, "note", [
      ...Array.from({ length: 60 }, (_, index) => ({
        note: "n" + (index % 20),
        plan: "pro",
      })),
      { note: "someone@example.com", plan: "pro" },
    ]);
    const { fields, examples } = await readFields("note");
    expect(JSON.stringify({ fields, examples })).not.toContain("someone@");
    expect(fields.find(({ path }) => path === "/note")).toMatchObject({
      values: [],
      personal: true,
    });
    expect(fields.find(({ path }) => path === "/plan")?.values).toHaveLength(1);
  });

  it("answers what one read per field answers, whatever the names", async () => {
    const rows = Array.from({ length: 60 }, (_, index) => ({
      amount: index % 7 ? index / 7 : index,
      many: "v" + index,
      "with space.dot/slash~tilde": index % 2 ? "a" : "",
      'quote"and\\back\\"[0]': index % 3,
      "items[0][name]": index % 4 ? "form" : "key",
      "tag[0]": { inner: index % 2 === 0 },
      未填写: index % 5 ? null : "值",
      nested: { "a.b": { c: index % 3 === 0 }, empty: {} },
      items: Array.from({ length: index % 3 }, (_, at) => ({
        sku: "s" + at,
        "k[1]": at,
        parts: [at, "x", null, [true]],
      })),
      mixed: index % 2 ? index : String(index),
    }));
    recordEvents(db, "names", rows);
    const [old, { fields }] = [
      await readOneByOne("names"),
      await readFields("names"),
    ];
    const plain = old.filter(
      ({ path }) => !path.includes("/*") && path !== "/mixed",
    );
    const listed = (path: string) => fields.find((item) => item.path === path);
    expect(plain).toHaveLength(8);
    for (const field of plain)
      expect(listed(field.path)).toEqual({
        ...field,
        distinct: field.moreValues ? 60 : field.values.length,
      });
    // Without values, but counted by record like any other field.
    const elements = old.filter(({ path }) => path.includes("/*"));
    expect(new Set(elements.map(({ path }) => path))).toEqual(
      new Set([
        "/items/*/sku",
        "/items/*/k[1]",
        "/items/*/parts/*",
        "/items/*/parts/*/*",
      ]),
    );
    for (const { path } of elements)
      expect(listed(path)).toMatchObject({
        events: Math.max(
          ...elements
            .filter((item) => item.path === path)
            .map(({ events }) => events),
        ),
        values: [],
      });
    expect(listed("/mixed")).toMatchObject({ mixed: true, values: [] });
    expect(fields.map(({ path }) => path)).toEqual([
      ...new Set(old.map(({ path }) => path)),
    ]);
  });

  it("needs four statements for any number of fields", async () => {
    const wide = Array.from({ length: 6 }, (_, row) =>
      Object.fromEntries(
        Array.from({ length: 210 }, (_, field) => [
          `f${String(field).padStart(3, "0")}`,
          row % 2,
        ]),
      ),
    );
    recordEvents(db, "wide", wide);
    const { fields, open } = await readFields("wide");
    expect(fields).toHaveLength(200);
    expect(open).toBe(true);
    expect(statements).toHaveLength(4);
  });

  it("tells which fields really repeat and what records carry", async () => {
    // Plans and regions share their counts without going together.
    recordEvents(
      db,
      "plans",
      [
        ["pro", "cn", "p", "a"],
        ["pro", "cn", "p", "b"],
        ["pro", "us", "p", "a"],
        ["free", "cn", "f", "b"],
        ["free", "us", "f", "a"],
        ["team", "us", "t", "b"],
        // Nothing is one value, however it is left out.
        [null, "", undefined, null],
      ].map(([plan, region, code, stage]) => ({ plan, region, code, stage })),
    );
    const { context } = await readFields("plans");
    expect(context).toEqual({
      visitors: "none",
      sessions: "none",
      pages: false,
      records: 7,
      distinct: { visitors: 0, sessions: 0 },
      twins: [["/code", "/plan"]],
    });
  });

  it("keeps two pairs apart that read the same end to end", async () => {
    recordEvents(db, "joined", [
      { planCode: "a", planName: "b\u0001c" },
      { planCode: "a\u0001b", planName: "c" },
      { planCode: "a", planName: "c" },
    ]);
    expect((await readFields("joined")).context.twins).toEqual([]);
    recordEvents(db, "nul", [
      { planCode: "a", planName: "\u0000bc" },
      { planCode: "a\u0000", planName: "bc" },
      { planCode: "a", planName: "bc" },
    ]);
    expect((await readFields("nul")).context.twins).toEqual([]);
  });

  it("checks what repeats among the fields of every further step", async () => {
    const names = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => prefix + (10 + i));
    recordEvents(
      db,
      "steps",
      Array.from({ length: 6 }, (_, index) => ({
        aAnchor: index % 2 ? "x" : "y",
        ...Object.fromEntries(names("b", 39).map((name) => [name, "one"])),
        cPlanCode: index < 2 ? "p1" : "p2",
        cPlanName: index < 2 ? "Plan 1" : "Plan 2",
        ...Object.fromEntries(names("d", 38).map((name) => [name, "one"])),
        ...Object.fromEntries(
          names("eLate", 8).map((name) => [name, index < 3 ? "u" : "v"]),
        ),
      })),
    );
    const { context } = await readFields("steps");
    expect(context.twins).toContainEqual(["/cPlanCode", "/cPlanName"]);
  });

  it("lists the same fields as the catalog where there are too many", async () => {
    recordEvents(db, "many", [
      Object.fromEntries([
        ...Array.from({ length: 200 }, (_, index) => [
          "a" + String(index).padStart(3, "0"),
          index,
        ]),
        ["z z", 1],
        ["a/", 1],
      ]),
    ]);
    const { fields, open } = await readFields("many");
    expect(open).toBe(true);
    expect(fields).toHaveLength(200);
    expect(fields.at(-1)!.path).toBe("/a199");
  });

  it("knows the events whose records have visits", async () => {
    await expect(readFields("signup")).resolves.toMatchObject({
      context: {
        visitors: "all",
        sessions: "all",
        pages: true,
        distinct: {
          visitors: expect.toSatisfy((count: number) => count > 0),
          sessions: expect.toSatisfy((count: number) => count > 0),
        },
      },
    });
    // Without any record, nothing says that anything is missing.
    await expect(readFields("never")).resolves.toEqual({
      fields: [],
      context: {
        visitors: "all",
        sessions: "all",
        pages: true,
        records: 0,
        distinct: { visitors: 0, sessions: 0 },
        twins: [],
      },
      open: false,
      examples: [],
    });
  });

  it("shows a few of the latest records, without what is personal", async () => {
    recordEvents(
      db,
      "signups",
      Array.from({ length: 40 }, (_, index) => ({
        plan: index % 2 ? "pro" : "free",
        email: `someone${index}@example.com`,
        // One note among many is about a person.
        note: index === 39 ? "call 13800138000" : "none",
        ...(index === 38 ? { extra: { step: 2 } } : {}),
      })),
    );
    const { fields, examples } = await readFields("signups");
    expect(examples).toEqual([
      {
        value: { plan: "pro", email: "•••", note: "•••" },
        masked: true,
        cut: false,
      },
      {
        value: { plan: "free", email: "•••", note: "none", extra: { step: 2 } },
        masked: true,
        cut: false,
      },
    ]);
    expect(fields.find(({ path }) => path === "/note")).toMatchObject({
      values: [],
      personal: true,
    });
    expect(JSON.stringify([fields, examples])).not.toMatch(
      /someone|13800138000/,
    );
    const latest = statements.find((sql) => sql.includes("AS payload"))!;
    expect(latest).toMatch(/ORDER BY ce\.occurred_at DESC\s+LIMIT 12$/);
    const [plan] = db
      .prepare("EXPLAIN QUERY PLAN " + latest)
      .all(...Array.from({ length: latest.split("?").length - 1 }, () => 1));
    expect(JSON.stringify(plan)).toMatch(/SEARCH ce USING .*INDEX/);
  });

  it("does without records that cannot be read or are too long", async () => {
    recordEvents(db, "long", [
      { plan: "a", text: "x".repeat(70_000) },
      { plan: "b" },
    ]);
    await expect(readFields("long")).resolves.toMatchObject({
      examples: [{ value: { plan: "b" } }],
    });
    refuse = (sql) => sql.includes("AS payload");
    await expect(readFields("long")).resolves.toMatchObject({
      context: { records: 2 },
      examples: [],
    });
  });

  it("keeps the values of sensitive fields on the server", async () => {
    recordEvents(db, "people", [
      { email: "someone@example.com", 姓名: "Someone", plan: "pro" },
    ]);
    const data = await readFields("people");
    expect(JSON.stringify(data)).not.toMatch(/someone/i);
    expect(data.fields).toHaveLength(3);
  });

  it("reports a failed read, and does without a failed comparison", async () => {
    recordEvents(db, "plans", [
      { plan: "pro", code: "p" },
      { plan: "free", code: "f" },
      { plan: "free", code: "f" },
    ]);
    await expect(readFields("plans")).resolves.toMatchObject({
      context: { twins: [["/code", "/plan"]] },
    });
    refuse = (sql) => sql.includes("count(DISTINCT hex(");
    await expect(readFields("plans")).resolves.toMatchObject({
      fields: [{ path: "/code" }, { path: "/plan" }],
      context: { twins: [] },
    });
    refuse = (sql) => sql.includes("json_tree");
    await expect(read("plans")).resolves.toEqual({
      ok: false,
      code: "data_unavailable",
    });
    await expect(
      read("plans", siteQueryContext("site-a", "public-share")),
    ).resolves.toEqual({ ok: false, code: "forbidden" });
  });

  it.each([
    ["$.plain", "/plain"],
    ['$."a.b"."c/d~e"', "/a.b/c~1d~0e"],
    ["$.items[*].tags[*]", "/items/*/tags/*"],
    [String.raw`$."q\"[*]"[*]`, '/q"[*]/*'],
  ])("reads %s as a pointer", (key, pointer) => {
    expect(pointerOfFullKey(key)).toBe(pointer);
  });
});
