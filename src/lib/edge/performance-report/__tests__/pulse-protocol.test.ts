import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";
import type { z } from "zod";

import {
  QUERY_REGISTRY,
  QUERY_VARIANTS,
  UNKNOWN_QUERY_ID,
} from "@/lib/edge/analytics-engine/query-registry";
import {
  decodeErrorDiagnostics,
  ERROR_DIAGNOSTIC_VOCABULARY as WORDS,
} from "@/lib/edge/observability/error-diagnostics";
import { NON_API_ROUTES } from "@/lib/edge/performance-report/ae";
import { performanceReportSchema } from "@/lib/edge/performance-report/protocol";
import { MAX_REPORT_BYTES } from "@/lib/edge/performance-report/sender";
import { apiApp } from "@/lib/hono/app";

const root = process.env.PULSE_PROTOCOL_CHECK_ROOT;

const API_ROUTES = apiApp.routes
  .filter(({ path }) => path.startsWith("/") && path !== "*")
  .map(({ path }) => "api:" + path);
const QUERY_IDS = [...QUERY_REGISTRY.keys(), UNKNOWN_QUERY_ID];
const VERSIONS = [
  "0.8.0",
  "0.8.0+0123456789ab",
  "1.12.3-beta.4+0123456",
  "unknown",
];

const at = <Item>(items: readonly Item[], index: number) =>
  items[index % items.length]!;

/** Diagnostics that together use every word the sender can write. */
function diagnostics() {
  const sample = (index: number, code: string, context: object) => {
    const decoded = decodeErrorDiagnostics({
      version: 1,
      diagnosticId: "00000000-0000-4000-8000-000000000000",
      dropped: 0,
      errors: [
        {
          code,
          category: at(WORDS.categories, index),
          operation: index ? at(WORDS.operations, index) : null,
          name: at(WORDS.names, index),
          message: index ? at(WORDS.messages, index) : null,
          stack: Array.from({ length: 8 }, (_, frame) => ({
            file: at(WORDS.files, index + frame),
            line: 12,
            column: 3,
          })),
          causes: [0, 1, 2].map((cause) => at(WORDS.messages, index + cause)),
          context,
          count: index + 1,
        },
      ],
    })?.errors[0];
    if (!decoded) throw new Error("The sender rejects its own words");
    return decoded;
  };
  const cycle = <Item>(length: number, make: (index: number) => Item) =>
    Array.from({ length }, (_, index) => make(index));
  const longest = Math.max(
    ...Object.values(WORDS).map((words) => words.length + 1),
  );
  const readerCodes = WORDS.codes.filter((code) =>
    code.startsWith("ae_reader_"),
  );
  return [
    ...cycle(longest, (index) => sample(index, at(WORDS.codes, index), {})),
    ...cycle(QUERY_IDS.length, (index) =>
      sample(index, "d1_operation_failed", {
        queryId: at(QUERY_IDS, index),
        variant: at(QUERY_VARIANTS, index),
        statementCount: index + 1,
      }),
    ),
    ...cycle(longest, (index) =>
      sample(index, at(readerCodes, index), {
        view: at(WORDS.views, index),
        statement: at(WORDS.statements, index),
        reason: at(WORDS.reasons, index),
        errorCode: at(WORDS.readerCodes, index),
        providerStatus: 400,
        retryable: index % 2 === 0,
        durationMs: 17,
      }),
    ),
  ];
}

/** Values that the schema checks with code, by the name of their field. */
const CHECKED: Record<string, readonly unknown[]> = {
  reportDate: [new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)],
  instanceId: ["00000000-0000-8000-8000-000000000001"],
  gitSha: ["0123456789abcdef0123456789abcdef01234567"],
  version: VERSIONS,
  build: VERSIONS,
  routeKey: [...new Set([...API_ROUTES, ...NON_API_ROUTES])],
  queryId: QUERY_IDS,
  id: QUERY_IDS,
  diagnostic: diagnostics(),
};

/**
 * Values that together use every option of a schema, and fill every list.
 * New fields and words are covered without a change here.
 */
function samples(schema: z.core.$ZodType, field = ""): readonly unknown[] {
  const { def } = (schema as z.core.$ZodTypes)._zod;
  switch (def.type) {
    case "literal":
      return def.values;
    case "enum":
      return Object.values(def.entries);
    case "boolean":
      return [true, false];
    case "number":
      return [field === "httpStatus" ? 500 : 1];
    case "nullable":
      return [...samples(def.innerType, field), null];
    case "array": {
      const items = samples(def.element, field);
      const limit = def.checks?.find(
        (check) => check._zod.def.check === "max_length",
      ) as z.core.$ZodCheckMaxLength | undefined;
      if (!limit) throw new Error(`The list "${field}" has no limit`);
      const max = limit._zod.def.maximum;
      return Array.from({ length: Math.ceil(items.length / max) }, (_, list) =>
        Array.from({ length: max }, (_, index) =>
          at(items, list * max + index),
        ),
      );
    }
    case "record": {
      const values = samples(def.valueType);
      return [
        Object.fromEntries(
          samples(def.keyType).map((key, index) => [key, at(values, index)]),
        ),
      ];
    }
    case "object": {
      const fields = Object.entries(def.shape).map(
        ([key, value]) => [key, samples(value, key)] as const,
      );
      return Array.from(
        { length: Math.max(...fields.map(([, values]) => values.length)) },
        (_, index) =>
          Object.fromEntries(
            fields.map(([key, values]) => [key, at(values, index)]),
          ),
      );
    }
    default:
      if (!CHECKED[field])
        throw new Error(`Add samples for the field "${field}" (${def.type})`);
      return CHECKED[field];
  }
}

/** Reports that fill one section each, so that they stay below the size limit. */
function reports() {
  const schema = performanceReportSchema(new Set(API_ROUTES));
  const { diagnostics: details } = schema.shape;
  const empty = {
    ...(samples(schema.omit({ diagnostics: true }))[0] as object),
    overview: { status: "no_data", builds: [] },
    routes: { status: "no_data", items: [] },
    diagnostics: {
      status: "no_data",
      hotspots: [],
      errors: [],
      errorSamples: [],
      slowSamples: [],
      limited: [],
    },
  };
  const sections = Object.entries(schema.shape)
    .filter(([key]) => key !== "diagnostics")
    .flatMap(([key, section]) =>
      samples(section, key).map((value) => ({ ...empty, [key]: value })),
    );
  const lists = Object.entries(details.shape).flatMap(([key, list]) =>
    samples(list, key).map((value) => ({
      ...empty,
      diagnostics: { ...empty.diagnostics, [key]: value },
    })),
  );
  return [...sections, ...lists].map((report) => {
    // Only what the sender itself would send has to be accepted.
    expect(schema.safeParse(report).error?.issues ?? []).toEqual([]);
    const body = JSON.stringify(report);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MAX_REPORT_BYTES);
    return body;
  });
}

interface Receiver {
  fetch(request: Request, env: unknown): Promise<Response>;
}

/** Send a report to the real endpoint and return what it would store. */
async function deliver(receiver: Receiver, body: string) {
  const stored: unknown[] = [];
  const response = await receiver.fetch(
    new Request("https://pulse.test/api/v1/reports", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    }),
    {
      INGEST_ENABLED: "1",
      DB: {
        prepare: () => ({
          bind: (...values: unknown[]) => {
            stored.push(...values);
            return { first: async () => ({ instance_id: values[0] }) };
          },
        }),
      },
    },
  );
  return { status: response.status, stored };
}

describe("performance report samples", () => {
  it("use every word of the sender", () => {
    const text = reports().join("\n");
    const words = [
      ...CHECKED.routeKey!,
      ...QUERY_IDS,
      ...QUERY_VARIANTS,
      ...Object.values(WORDS).flat(),
    ];
    expect(
      words.filter((word) => !text.includes(JSON.stringify(word))),
    ).toEqual([]);
  });
});

describe.skipIf(!root)("Pulse receiver", () => {
  it("accepts and stores all that the sender can report", async () => {
    const { default: receiver } = (await import(
      /* @vite-ignore */ pathToFileURL(resolve(root!, "src/index.ts")).href
    )) as { default: Receiver };
    for (const body of reports()) {
      const { status, stored } = await deliver(receiver, body);
      expect(
        status,
        `Pulse rejects a report. Change Pulse first: ${body.slice(0, 2000)}`,
      ).toBe(201);
      const saved = stored.find(
        (value): value is string =>
          typeof value === "string" && value.startsWith('{"schemaVersion"'),
      );
      expect(JSON.parse(saved ?? "null")).toEqual(JSON.parse(body));
    }
    // The check itself has to notice a rejected report.
    const unknown = { ...JSON.parse(reports()[0]!), unexpected: 1 };
    expect((await deliver(receiver, JSON.stringify(unknown))).status).toBe(400);
  });
});
