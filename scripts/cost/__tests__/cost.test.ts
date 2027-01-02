import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { collect, defaultWindow, writtenTable } from "../collect";
import { run } from "../index";
import {
  applyWhatIf,
  growthToOverage,
  listPrice,
  listTotal,
  monthlyAccountUsage,
  overage,
  parseSnapshot,
  type Snapshot,
  writeUsage,
} from "../model";
import { compareReport, costReport } from "../report";

const snapshot = (): Snapshot => ({
  schema: 1,
  script: "insightflare",
  from: "2027-01-01T00:00:00Z",
  to: "2027-01-02T00:00:00Z",
  records: 1000,
  steps: {
    submit: {
      workerRequests: 1200,
      workerCpuMs: 9000,
      kvReads: 20,
      logGb: 0.008,
      invocationLogGb: 0.006,
      aePoints: 2400,
      invocationPoints: 1200,
    },
    ingest: {
      doRequests: 1000,
      doGbSeconds: 8,
      doRowsRead: 5000,
      doRowsWritten: 1000,
      logGb: 0.004,
      invocationLogGb: 0.001,
      aePoints: 1500,
      invocationPoints: 1000,
    },
    alarm: {
      doRequests: 130,
      doGbSeconds: 5,
      doRowsRead: 2000,
      doRowsWritten: 240,
      d1RowsWritten: 3500,
      d1RowsRead: 2500,
      logGb: 0.0005,
      invocationLogGb: 0.0001,
    },
    reconcile: { doRequests: 30, doGbSeconds: 0.1, logGb: 0.0001 },
  },
  otherInScript: { workerRequests: 300, d1RowsRead: 1e6 },
  otherInAccount: { doRequests: 10_000, logGb: 0.1 },
  checks: { logEventsSampled: 100 },
});

describe("list price and bill", () => {
  it("prices every unit at the official rate", () => {
    expect(listPrice({ d1RowsWritten: 2e6 }, "d1RowsWritten")).toBeCloseTo(2);
    expect(listPrice({ doGbSeconds: 1e6 }, "doGbSeconds")).toBeCloseTo(12.5);
    expect(listPrice({ logGb: 4 }, "logGb")).toBeCloseTo(1);
    expect(listPrice({ workerCpuMs: 1e6 }, "workerCpuMs")).toBeCloseTo(0.02);
  });

  it("matches Cloudflare's own worked examples", () => {
    // Durable Objects example 1: 1.5 million requests cost $0.15.
    expect(overage({ doRequests: 1.5e6 }, "doRequests")).toBeCloseTo(0.15);
    // Observability example: 75 GB ingested, 17.5 GB-month stored, $7.00.
    expect(
      overage({ logGb: 75 }, "logGb") +
        overage({ logStorageGbMonth: 17.5 }, "logStorageGbMonth"),
    ).toBeCloseTo(7);
    // Workers example 1: 15 million requests at 7 ms cost $3.00 above the plan.
    expect(
      overage({ workerRequests: 15e6 }, "workerRequests") +
        overage({ workerCpuMs: 105e6 }, "workerCpuMs"),
    ).toBeCloseTo(3);
  });

  it("does not charge included usage or round dust up to a unit", () => {
    expect(overage({ doRequests: 1e6 }, "doRequests")).toBe(0);
    expect(overage({ doGbSeconds: 400_000.0000001 }, "doGbSeconds")).toBe(0);
  });

  it("keeps planned prices out of the total unless asked for", () => {
    expect(listTotal({ aePoints: 1e6 })).toBe(0);
    expect(listTotal({ aePoints: 1e6 }, { planned: true })).toBeCloseTo(0.25);
  });
});

describe("snapshots", () => {
  it("adds the steps and derives stored log volume", () => {
    const usage = writeUsage(snapshot());
    expect(usage.doRequests).toBe(1160);
    expect(usage.logGb).toBeCloseTo(0.0126);
    expect(usage.logStorageGbMonth).toBeCloseTo((0.0126 * 7) / 30);
  });

  it("grows only the write path", () => {
    const month = monthlyAccountUsage(snapshot(), 2);
    expect(month.doRequests).toBeCloseTo((1160 * 2 + 10_000) * 30);
    expect(month.workerRequests).toBeCloseTo((1200 * 2 + 300) * 30);
  });

  it("finds the growth at which a resource is charged", () => {
    const growth = growthToOverage(snapshot(), "doRequests")!;
    expect(monthlyAccountUsage(snapshot(), growth).doRequests).toBeCloseTo(1e6);
    const none = snapshot();
    for (const step of Object.values(none.steps)) delete step.kvReads;
    expect(growthToOverage(none, "kvReads")).toBeNull();
  });

  it("rejects files that are not snapshots", () => {
    expect(() => parseSnapshot("{}")).toThrow("Not a cost snapshot");
    expect(parseSnapshot(JSON.stringify(snapshot())).records).toBe(1000);
    for (const requests of ["100", -1]) {
      const broken = JSON.parse(JSON.stringify(snapshot()));
      broken.steps.submit.workerRequests = requests;
      expect(() => parseSnapshot(JSON.stringify(broken))).toThrow("snapshot");
    }
  });
});

describe("what-if", () => {
  it("removes only the log events Cloudflare writes", () => {
    const after = applyWhatIf(snapshot(), { noInvocationLogs: true });
    expect(writeUsage(after).logGb).toBeCloseTo(0.0126 - 0.0071);
  });

  it("samples only the Worker's own log records", () => {
    const after = applyWhatIf(snapshot(), { logSample: 0 });
    expect(writeUsage(after).logGb).toBeCloseTo(0.0071);
  });

  it("merges calls without touching CPU, duration or analytics records", () => {
    const after = applyWhatIf(snapshot(), {
      mergeRequests: 2,
      mergeDoCalls: 4,
    });
    expect(after.steps.submit).toMatchObject({
      workerRequests: 600,
      workerCpuMs: 9000,
      aePoints: 1800,
      logGb: 0.004,
    });
    expect(after.steps.ingest).toMatchObject({
      doRequests: 250,
      doRowsWritten: 250,
      doGbSeconds: 8,
      logGb: 0.001,
    });
    expect(after.records).toBe(1000);
  });

  it("rejects impossible changes", () => {
    expect(() => applyWhatIf(snapshot(), { logSample: 2 })).toThrow();
    expect(() => applyWhatIf(snapshot(), { mergeRequests: 0 })).toThrow();
  });
});

describe("reports and commands", () => {
  it("compares different traffic per 1,000 records", () => {
    const after = snapshot();
    after.records = 2000;
    for (const step of Object.values(after.steps))
      for (const key of Object.keys(step) as Array<keyof typeof step>)
        step[key]! *= 2;
    const total = compareReport(snapshot(), after)
      .split("\n")
      .find((line) => line.includes("Total charged"))!;
    expect(total).toContain("+100.0%");
    expect(total).toContain("+0.0%");
  });

  it("runs on saved files", async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "cost-")), "a.json");
    writeFileSync(file, JSON.stringify(snapshot()));
    expect(await run(["report", file])).toBe(costReport(snapshot()));
    expect(await run(["whatif", file, "--d1-rows-saved", "500"])).toContain(
      "-",
    );
    expect(await run(["forecast", file, "--growth", "1,20"])).toContain("20x");
    expect(await run(["price", "doRequests=1500000"])).toContain("$0.15");
    await expect(run(["price", "nothing=1"])).rejects.toThrow("Unknown");
    await expect(run(["price", "kvReads="])).rejects.toThrow("number");
    await expect(run(["price", "kvReads"])).rejects.toThrow("number");
    await expect(run(["price", "kvReads=-1"])).rejects.toThrow("negative");
    await expect(run(["whatif", file, "--d1-rows-saved=-500"])).rejects.toThrow(
      "negative",
    );
    // Stored volume typed in from a bill wins over the derived one.
    expect(await run(["price", "logGb=75", "logStorageGbMonth=30"])).toContain(
      "$8.25",
    );
    await expect(run(["report"])).rejects.toThrow("required");
  });
});

describe("collect", () => {
  it("names the table a statement writes to", () => {
    expect(writtenTable('INSERT INTO "visits" (a) VALUES (?)')).toBe("visits");
    expect(writtenTable("WITH x AS (SELECT 1) UPDATE events SET a=1")).toBe(
      "events",
    );
    expect(writtenTable("INSERT OR IGNORE INTO event_names(id)")).toBe(
      "event_names",
    );
    expect(writtenTable("CREATE INDEX IF NOT EXISTS i ON events(a)")).toBe(
      "index on events",
    );
    expect(writtenTable("SELECT * FROM visits")).toBeNull();
  });

  it("uses full hours and leaves the running one out", () => {
    const now = Date.parse("2027-01-02T10:05:00Z");
    const window = defaultWindow(now);
    expect(new Date(window.to).toISOString()).toBe("2027-01-02T09:00:00.000Z");
    expect(window.to - window.from).toBe(24 * 3_600_000);
  });

  it("splits totals by step and never counts a unit twice", async () => {
    const from = Date.parse("2027-01-01T00:00:00Z");
    const sent: string[] = [];
    let throttled = false;
    let databases = 1;
    let retired = [30];
    const fake = (async (url: string, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      sent.push(body);
      const reply = (value: unknown) =>
        new Response(JSON.stringify(value), { status: 200 });
      if (url.includes("/namespaces"))
        return reply({
          result: [
            { id: "in", script: "app", class: "IngestDurableObject" },
            { id: "task", script: "app", class: "TaskRunner" },
            { id: "room", script: "chat", class: "Room" },
          ],
        });
      if (url.includes("/d1/database"))
        return reply({
          result: [
            { uuid: "db", name: "app" },
            { uuid: "db2", name: "chat" },
          ],
        });
      if (url.endsWith("/graphql")) {
        const row = (dimensions: object, sum: object, count?: number) => ({
          dimensions,
          sum,
          count,
        });
        return reply({
          data: {
            viewer: {
              accounts: [
                {
                  workers: [
                    row(
                      { scriptName: "app", eventType: "fetch" },
                      { requests: 150, cpuTimeUs: 2_000_000 },
                    ),
                    row(
                      { scriptName: "chat", eventType: "fetch" },
                      { requests: 50, cpuTimeUs: 100_000 },
                    ),
                  ],
                  calls: [
                    row({ namespaceId: "in", type: "http" }, { requests: 110 }),
                    row({ namespaceId: "in", type: "alarm" }, { requests: 10 }),
                    row(
                      { namespaceId: "room", type: "hibernation" },
                      { requests: 200 },
                    ),
                  ],
                  objects: [
                    row(
                      { namespaceId: "in" },
                      { duration: 12, rowsRead: 300, rowsWritten: 120 },
                    ),
                    row(
                      { namespaceId: "task" },
                      { duration: 3, rowsRead: 5, rowsWritten: 2 },
                    ),
                    row(
                      { namespaceId: "room" },
                      { duration: 9, rowsRead: 1, rowsWritten: 1 },
                    ),
                  ],
                  d1: [
                    row(
                      { databaseId: "db" },
                      { rowsRead: 900, rowsWritten: 100 },
                    ),
                    row(
                      { databaseId: "db2" },
                      { rowsRead: 40, rowsWritten: 4 },
                    ),
                  ],
                  statements: [
                    row(
                      { query: "INSERT INTO visits VALUES (?)" },
                      { rowsRead: 20, rowsWritten: 160 },
                    ),
                    row(
                      { query: "INSERT INTO scheduled_task_runs VALUES (?)" },
                      { rowsRead: 0, rowsWritten: 40 },
                    ),
                  ],
                  d1Size: Array.from({ length: databases }, () => [
                    {
                      dimensions: { databaseId: "db", datetimeHour: "b" },
                      max: { databaseSizeBytes: 3e8 },
                    },
                    {
                      dimensions: { databaseId: "db", datetimeHour: "a" },
                      max: { databaseSizeBytes: 2e8 },
                    },
                    {
                      dimensions: { databaseId: "db2", datetimeHour: "b" },
                      max: { databaseSizeBytes: 1e8 },
                    },
                  ]).flat(),
                  objectSize: [],
                  kv: [row({ namespaceId: "kv" }, { requests: 400 })],
                  points: [
                    row({ dataset: "insightflare_request_events" }, {}, 100),
                    ...retired.map((count) =>
                      row({ dataset: "insightflare_event_facts" }, {}, count),
                    ),
                    row(
                      { dataset: "insightflare_invocation_metrics" },
                      {},
                      500,
                    ),
                    row({ dataset: "sink" }, {}, 7),
                  ],
                },
              ],
            },
          },
        });
      }
      const query = JSON.parse(body) as {
        view: string;
        parameters: {
          filters: Array<{ key: string; value: string }>;
          calculations?: Array<{ key?: string; alias: string }>;
        };
      };
      if (query.view === "events")
        return reply({
          result: {
            events: { events: [{ $metadata: { eventSize: 1000 } }] },
          },
        });
      const keys = query.parameters.filters.map((filter) => filter.value);
      const calls = (values: Record<string, number>) =>
        Object.entries(values).find(([name]) => keys.includes(name))?.[1] ?? 0;
      // The log API answers 429 when it has scanned too much.
      if (!throttled) {
        throttled = true;
        return new Response("slow down", { status: 429 });
      }
      const value = (key: string | undefined) =>
        key === "performance.kvOperations"
          ? calls({ "/submit": 6 })
          : key === "$workers.cpuTimeMs"
            ? calls({ "POST /submit": 800, stateless: 1600 })
            : key === "$workers.wallTimeMs"
              ? calls({ "POST /ingest": 300, alarm: 100 })
              : key === "performance.doSqlRowsWritten"
                ? calls({ "/ingest": 100, alarm: 20 })
                : key
                  ? calls({ "/ingest": 10, alarm: 10 })
                  : calls({
                      "POST /submit": 110,
                      "/submit": 110,
                      "POST /ingest": 100,
                      "/ingest": 100,
                      alarm: 10,
                      "POST /reconcile": 10,
                      "/reconcile": 10,
                    });
      return reply({
        result: {
          calculations: query.parameters.calculations!.map(
            ({ key, alias }) => ({
              alias,
              aggregates: [{ value: value(key) }],
            }),
          ),
        },
      });
    }) as unknown as typeof fetch;

    const measure = (hours: number) =>
      collect({
        accountId: "acct-123",
        token: "secret-token",
        script: "app",
        database: "app",
        from,
        to: from + hours * 3_600_000,
        fetch: fake,
      });
    const result = await measure(24);
    expect(result.records).toBe(100);
    // Shares come from logs, totals from the account's analytics.
    expect(result.steps.submit.workerCpuMs).toBeCloseTo(1000);
    expect(result.steps.ingest.doGbSeconds).toBeCloseTo(9);
    expect(result.steps.alarm.doGbSeconds).toBeCloseTo(3);
    expect(result.steps.ingest.doRowsWritten).toBeCloseTo(100);
    // 160 of 200 statement rows belong to the flush; the total was 100.
    expect(result.steps.alarm.d1RowsWritten).toBeCloseTo(80);
    expect(result.otherInScript.d1RowsWritten).toBeCloseTo(20);
    expect(result.otherInScript.doGbSeconds).toBeCloseTo(3);
    expect(result.otherInAccount).toMatchObject({
      workerRequests: 50,
      doRequests: 10,
      d1RowsWritten: 4,
      kvReads: 394,
      aePoints: 7,
    });
    expect(result.steps.submit.logGb).toBeCloseTo((220 * 1000) / 1e9);
    expect(result.stored!.accountD1).toBeCloseTo(0.4);
    expect(result.stored!.d1Added).toBeCloseTo(0.1);
    expect(costReport(result)).toContain("D1 grew by 100.0 MB");
    expect(sent.join("")).not.toContain("secret-token");
    expect(JSON.stringify(result)).not.toContain("acct-123");

    // Samples stay inside the window, however short it is.
    sent.length = 0;
    await measure(1);
    const samples = sent.filter((body) => body.includes('"view":"events"'));
    expect(samples.length).toBeGreaterThan(12);
    for (const body of samples) {
      const { timeframe } = JSON.parse(body);
      expect(timeframe.from).toBeGreaterThanOrEqual(from);
      expect(timeframe.to).toBeLessThanOrEqual(from + 3_600_000);
      expect(timeframe.to).toBeGreaterThan(timeframe.from);
    }

    // Versions after v0.8 write no traffic or event facts: missing, not zero.
    expect(result.steps.ingest.aePoints).toBe(130);
    expect(result.checks.retiredDatasetPoints).toBe(30);
    retired = [0];
    expect((await measure(24)).checks.retiredDatasetPoints).toBe(0);
    retired = [];
    const later = await measure(24);
    expect(later.checks.retiredDatasetPoints).toBe("not written");
    expect(later.steps.ingest.aePoints).toBe(100);
    expect(later.steps.submit).toEqual(result.steps.submit);

    databases = 2000;
    await expect(measure(24)).rejects.toThrow("d1Size");
  });

  it("refuses a window that is not made of full hours", async () => {
    await expect(
      collect({
        accountId: "a",
        token: "t",
        script: "s",
        database: "d",
        from: 1,
        to: 3_600_000,
      }),
    ).rejects.toThrow("full UTC hour");
  });
});
