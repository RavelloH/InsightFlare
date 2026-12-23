import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";

import { expect, type Page, test } from "@playwright/test";
import { z } from "zod";

import { P3_PRESETS } from "../src/lib/custom-dashboards/contract/visualization-v2";
import {
  assertP3LocalOrigin,
  checkP3RuntimeData,
  inspectP3Visual,
  installP3DemoWorkerObservation,
  openP3Dashboard,
  p3CardDataPath,
  readP3RuntimeData,
  verifyP3DemoText,
} from "./support/p3-canvas-browser";
import {
  createP3Matrix,
  P3_EVIDENCE_PROFILES,
  type P3EvidenceCase,
  type P3Fixture,
  type P3Manifest,
  type P3SemanticEvidence,
  type P3VisualEvidence,
  resolveP3Fixture,
  summarizeP3Matrix,
} from "./support/p3-canvas-matrix";

const tag = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("value"),
    value: z.union([z.string().max(500), z.number().finite(), z.boolean()]),
  }),
  z.strictObject({ kind: z.literal("null") }),
  z.strictObject({ kind: z.literal("missing") }),
]);
const fixture = z.strictObject({
  dashboardId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  cardId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  minimumRows: z.number().int().min(1).max(1000).optional(),
  expectedText: z.string().min(1).max(500).optional(),
  oracle: z
    .array(
      z.strictObject({
        datasetId: z.string().min(1).max(64),
        fieldId: z.string().min(1).max(64),
        key: z.array(tag).max(8).optional(),
        expected: tag,
      }),
    )
    .max(32)
    .optional(),
});
const manifestSchema = z
  .strictObject({
    mode: z.enum(["demo-worker", "authenticated"]),
    expectedCandidateSha: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .optional(),
    requireClean: z.boolean().optional(),
    storageState: z.string().min(1).max(1000).optional(),
    deniedStorageState: z.string().min(1).max(1000).optional(),
    locale: z.enum(["en", "zh", "zh-tw", "ja"]).optional(),
    fixtures: z.record(z.string().min(3).max(100), fixture).optional(),
    screenshots: z.boolean().optional(),
    presets: z.array(z.string().min(1).max(35)).max(48).optional(),
  })
  .superRefine((parsed, ctx) => {
    if (parsed.mode === "authenticated" && !parsed.storageState)
      ctx.addIssue({
        code: "custom",
        path: ["storageState"],
        message:
          "Real authenticated evidence needs a local viewer storage state",
      });
  });

const manifestPath = process.env.INSIGHTFLARE_P3_MATRIX_MANIFEST;
const inlineMode = process.env.INSIGHTFLARE_P3_MATRIX_MODE;

async function readManifest(): Promise<P3Manifest> {
  const input: unknown = manifestPath
    ? JSON.parse(await readFile(manifestPath, "utf8"))
    : { mode: inlineMode };
  const parsed = manifestSchema.parse(input);
  return parsed as P3Manifest;
}

function candidateState() {
  const run = (args: string[]) =>
    execFileSync("git", args, { encoding: "utf8", timeout: 15_000 }).trim();
  return {
    sha: run(["rev-parse", "HEAD"]),
    clean: run(["status", "--porcelain=v1"]) === "",
  };
}

function reportError(error: unknown): string {
  return stripVTControlCharacters(
    error instanceof Error ? error.message : String(error),
  )
    .split("\n")
    .slice(0, 4)
    .join(" ")
    .slice(0, 400);
}

function failed(row: P3EvidenceCase, error: unknown) {
  row.status = "failed";
  row.reason = reportError(error);
}

async function describeP3FailedVisual(page: Page, fixture: P3Fixture) {
  if (page.isClosed()) return "Browser closed before diagnostics";
  return page
    .evaluate(({ dashboardId, cardId }) => {
      const card = document.querySelector(
        '[data-card-id="' + CSS.escape(cardId) + '"]',
      );
      const root =
        document.querySelector('[role="dialog"] [data-canvas-density]') ??
        card?.querySelector("[data-canvas-density]");
      const bounds = (el: Element | null | undefined) => {
        const r = el?.getBoundingClientRect();
        return r ? [Math.round(r.width), Math.round(r.height)] : null;
      };
      const worker = (
        window as unknown as {
          __p3DemoProof?: {
            cardData: Record<
              string,
              {
                status: number;
                payload?: {
                  data?: {
                    status?: string;
                    datasets?: { rows?: unknown[] }[];
                  };
                };
              }
            >;
          };
        }
      ).__p3DemoProof?.cardData[dashboardId + "/" + cardId];
      const describe = {
        card: bounds(card),
        canvas: bounds(root),
        chart: bounds(root?.querySelector("[data-chart]")),
        responsive: bounds(
          root?.querySelector(".recharts-responsive-container"),
        ),
        svg: Array.from(root?.querySelectorAll("svg") ?? [])
          .slice(0, 12)
          .map(bounds),
        series: root?.querySelectorAll(
          ".recharts-line-curve,.recharts-area-area,.recharts-bar-rectangle,.recharts-scatter-symbol,[data-canvas-mark]",
        ).length,
        visualStatusElement: Boolean(root?.querySelector('[role="status"]')),
        worker: worker?.status,
        provider: worker?.payload?.data?.status,
        datasetRows: worker?.payload?.data?.datasets?.map(
          (set) => set.rows?.length ?? 0,
        ),
      };
      return JSON.stringify(describe);
    }, fixture)
    .catch(() => "Visual diagnostics unavailable");
}

/** Opt-in: normal ordered P2/production E2E retains its existing fixtures and gates. */
test("P3 matrix: real query results, responsive geometry and keyboard Focus", async ({
  browser,
  baseURL,
}, testInfo) => {
  test.skip(
    !manifestPath && !inlineMode,
    "No P3 browser proof requested; generate the explicit NOT_RUN matrix separately.",
  );
  test.setTimeout(20 * 60_000);
  if (!baseURL)
    throw Error(
      "Run against the isolated loopback Demo or authenticated E2E server",
    );
  const base = assertP3LocalOrigin(baseURL);
  const run = await readManifest();
  const candidate = candidateState();
  if (run.expectedCandidateSha)
    expect(candidate.sha).toBe(run.expectedCandidateSha);
  if (run.requireClean)
    expect(
      candidate.clean,
      "Final review proof must use a clean candidate",
    ).toBe(true);
  const matrix = createP3Matrix(candidate, run.mode);
  const errorLog: string[] = [];
  const checks = {
    anonymousCardData: "not-run" as "passed" | "failed" | "not-run",
    otherViewerCardData: "not-run" as "passed" | "failed" | "not-run",
    pageErrors: errorLog,
  };
  const file = testInfo.outputPath("p3-canvas-coverage.json");
  const viewer = await browser.newContext({
    baseURL: base.origin,
    locale:
      run.locale === "ja"
        ? "ja-JP"
        : run.locale === "zh"
          ? "zh-CN"
          : run.locale === "zh-tw"
            ? "zh-TW"
            : "en-US",
    storageState: run.storageState,
  });
  if (run.mode === "demo-worker") {
    const ids = [
      ...new Set(
        matrix.cases.flatMap((row) => {
          const authored = resolveP3Fixture(run, row);
          return authored ? [authored.dashboardId] : [];
        }),
      ),
    ];
    await viewer.addInitScript(installP3DemoWorkerObservation, ids);
  }
  const page = await viewer.newPage();
  // One control that never appears must not use up the time of every case.
  page.setDefaultTimeout(15_000);
  // The first page also waits for the Worker to start.
  page.setDefaultNavigationTimeout(60_000);
  page.on("pageerror", (error) => {
    if (errorLog.length < 80) errorLog.push(reportError(error));
  });
  const grouped = new Map<
    string,
    {
      sample: P3EvidenceCase;
      entries: { row: P3EvidenceCase; fixture: P3Fixture }[];
    }
  >();
  const semantic = new Map<string, P3SemanticEvidence>();
  const verifiedRuntime = new Set<string>();
  const checkpoint = () =>
    writeFile(
      file,
      JSON.stringify(
        {
          ...matrix,
          checkedAt: new Date().toISOString(),
          summary: summarizeP3Matrix(matrix),
          negativeAndRuntimeChecks: checks,
        },
        null,
        2,
      ) + "\n",
    );
  try {
    for (const row of matrix.cases) {
      if (run.presets && !run.presets.includes(row.preset)) {
        row.reason = "Not selected in this bounded browser run";
        continue;
      }
      const saved = resolveP3Fixture(run, row);
      if (!saved) {
        row.reason = "No isolated authored fixture for this allowed size";
        continue;
      }
      const key = saved.dashboardId + "/" + row.profile;
      const group = grouped.get(key) ?? { sample: row, entries: [] };
      group.entries.push({ row, fixture: saved });
      grouped.set(key, group);
    }
    await checkpoint();
    for (const group of grouped.values()) {
      const first = group.entries[0]!;
      try {
        await openP3Dashboard(page, run, first.fixture, first.row.profile);
      } catch (error) {
        for (const entry of group.entries) failed(entry.row, error);
        await checkpoint();
        continue;
      }
      for (const { row, fixture: saved } of group.entries) {
        try {
          const key = saved.dashboardId + "/" + saved.cardId;
          const visual = await inspectP3Visual(
            page,
            row,
            saved,
            testInfo,
            run.screenshots ?? true,
          );
          const data =
            semantic.get(key) ??
            (row.preset === "text" && run.mode === "demo-worker"
              ? await verifyP3DemoText(page, saved)
              : checkP3RuntimeData(
                  await readP3RuntimeData(page, run, saved),
                  row,
                  run,
                  saved,
                ));
          semantic.set(key, data);
          row.visual = visual;
          row.semantic = data;
          row.status =
            data.oracle === "passed" ? "passed" : "rendered-without-oracle";
          row.reason =
            data.oracle === "passed"
              ? undefined
              : "Live result and rendered data verified; no independent expected fixture values";
          verifiedRuntime.add(key);
        } catch (error) {
          failed(row, error);
          row.reason +=
            " | diagnostics " + (await describeP3FailedVisual(page, saved));
        }
      }
      await checkpoint();
    }
    if (run.mode === "authenticated") {
      const sample = [...grouped.values()]
        .flatMap(({ entries }) => entries)
        .find(
          ({ row, fixture: saved }) =>
            row.preset !== "text" &&
            verifiedRuntime.has(saved.dashboardId + "/" + saved.cardId),
        )?.fixture;
      if (sample) {
        const anonymous = await browser.newContext({ baseURL: base.origin });
        try {
          const denied = await anonymous.request.get(p3CardDataPath(sample), {
            maxRedirects: 0,
          });
          checks.anonymousCardData = [401, 403, 404].includes(denied.status())
            ? "passed"
            : "failed";
        } finally {
          await anonymous.close();
        }
        if (run.deniedStorageState) {
          const other = await browser.newContext({
            baseURL: base.origin,
            storageState: run.deniedStorageState,
          });
          try {
            const denied = await other.request.get(p3CardDataPath(sample), {
              maxRedirects: 0,
            });
            checks.otherViewerCardData = [403, 404].includes(denied.status())
              ? "passed"
              : "failed";
          } finally {
            await other.close();
          }
        }
      }
    }
  } finally {
    await viewer.close();
    await checkpoint();
    await testInfo.attach("P3 Canvas coverage", {
      path: file,
      contentType: "application/json",
    });
  }
  const summary = summarizeP3Matrix(matrix);
  expect(matrix.cases.map(({ id }) => id).sort()).toEqual(
    P3_PRESETS.flatMap(({ id, allowedSizes }) =>
      allowedSizes.flatMap((size) =>
        P3_EVIDENCE_PROFILES.map((profile) => [id, size, profile].join("/")),
      ),
    ).sort(),
  );
  expect(errorLog, "Browser page exceptions").toHaveLength(0);
  expect(checks.anonymousCardData, "Anonymous visibility boundary").not.toBe(
    "failed",
  );
  expect(
    checks.otherViewerCardData,
    "Cross-viewer visibility boundary",
  ).not.toBe("failed");
  expect(
    summary.counts.failed,
    "See JSON matrix attachment for each failing selector or data contract",
  ).toBe(0);
  if (process.env.INSIGHTFLARE_P3_REQUIRE_ORACLE === "1") {
    expect(
      summary.allPassed,
      "All legal presets/sizes/profiles require live geometry and independent expected values",
    ).toBe(true);
    if (run.mode === "authenticated") {
      expect(checks.anonymousCardData).toBe("passed");
      expect(checks.otherViewerCardData).toBe("passed");
    }
  } else {
    expect(
      verifiedRuntime.size,
      "At least one live case is needed for browser proof",
    ).toBeGreaterThan(0);
  }
});

test("P3 Dashboard stress: c999 real viewport, progressive full catalog load and local browser samples", async ({
  browser,
  baseURL,
}, testInfo) => {
  test.skip(
    process.env.INSIGHTFLARE_P3_STRESS !== "1",
    "Explicit local stress run only",
  );
  test.setTimeout(240_000);
  if (!baseURL) throw Error("An isolated loopback Worker Preview is required");
  const base = assertP3LocalOrigin(baseURL);
  const dashboardId = "00000000-0000-4000-8000-00000000c999";
  const candidate = candidateState();
  const cases = createP3Matrix(candidate, "demo-worker").cases.filter(
    (row) => row.defaultSize && row.profile === "6",
  );
  const representative = cases[0];
  if (!representative) throw Error("Expected populated registry");
  const samples = {
    firstReady: null as null | {
      elapsedMs: number;
      nodes: number;
      heapBytes: number | null;
    },
    afterScroll: null as null | {
      elapsedMs: number;
      nodes: number;
      heapBytes: number | null;
    },
    distinctActualWorkerCardReplies: [] as string[],
    actualWorkerBatchReplies: [] as Array<{
      dashboardId: string;
      requested: string[];
      returned: string[];
      status: number;
    }>,
    rendered: [] as P3VisualEvidence[],
    failed: [] as { preset: string; reason: string }[],
    browserErrors: [] as string[],
  };
  const path = testInfo.outputPath("p3-c999-stress.json");
  const context = await browser.newContext({
    baseURL: base.origin,
    locale: "en-US",
  });
  await context.addInitScript(installP3DemoWorkerObservation, [dashboardId]);
  const page = await context.newPage();
  page.on("pageerror", (error) => {
    if (samples.browserErrors.length < 50)
      samples.browserErrors.push(reportError(error));
  });
  const started = performance.now();
  const sample = async () => {
    const metrics = await page.evaluate(() => {
      const memory = (
        performance as Performance & { memory?: { usedJSHeapSize: number } }
      ).memory;
      return {
        nodes: document.getElementsByTagName("*").length,
        heapBytes: memory?.usedJSHeapSize ?? null,
      };
    });
    return { elapsedMs: Math.round(performance.now() - started), ...metrics };
  };
  const checkpoint = () =>
    writeFile(
      path,
      JSON.stringify(
        {
          candidate,
          dashboardId,
          expectedCards: cases.length,
          samples,
          scope:
            "One Chromium browser, production Demo preview, desktop 6 columns; timings include Playwright navigation/scroll/waits.",
          limits: {
            httpAndSsrConcurrency:
              "not-run: Demo transport dispatches through Web Worker, not an HTTP request pool",
            cloudResourceUsage: "not-run",
            heapBytes:
              "Optional Chromium estimate; not an isolation or leak benchmark",
            numericalAccuracy:
              "Separate raw Demo oracle and D1/SQLite tests, not stress timing",
          },
        },
        null,
        2,
      ) + "\n",
    );
  try {
    await openP3Dashboard(
      page,
      { mode: "demo-worker" },
      {
        dashboardId,
        cardId: representative.preset,
      },
      "6",
    );
    const cards = page.locator("[data-dashboard-columns] [data-card-id]");
    await expect(cards).toHaveCount(cases.length);
    expect(
      await cards.evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute("data-card-id")).sort(),
      ),
    ).toEqual(cases.map(({ preset }) => preset).sort());
    await expect(
      page.locator("[data-canvas-preset][data-canvas-density]").first(),
    ).toBeVisible({ timeout: 15_000 });
    samples.firstReady = await sample();
    await checkpoint();
    for (const [index, row] of cases.entries()) {
      try {
        const visual = await inspectP3Visual(
          page,
          row,
          { dashboardId, cardId: row.preset },
          testInfo,
          false,
        );
        samples.rendered.push(visual);
      } catch (error) {
        samples.failed.push({
          preset: row.preset,
          reason:
            reportError(error) +
            " | diagnostics " +
            (await describeP3FailedVisual(page, {
              dashboardId,
              cardId: row.preset,
            })),
        });
      }
      if (index % 8 === 7) await checkpoint();
    }
    samples.afterScroll = await sample();
    samples.actualWorkerBatchReplies = await page.evaluate((id) => {
      const batches =
        (
          window as unknown as {
            __p3DemoProof?: {
              batches: typeof samples.actualWorkerBatchReplies;
            };
          }
        ).__p3DemoProof?.batches ?? [];
      return batches.filter(({ dashboardId }) => dashboardId === id);
    }, dashboardId);
    samples.distinctActualWorkerCardReplies = await page.evaluate((id) => {
      const observed =
        (
          window as unknown as {
            __p3DemoProof?: {
              cardData: Record<
                string,
                {
                  status: number;
                  payload?: {
                    data?: {
                      cardId?: string;
                      status?: string;
                      queriesExecuted?: number;
                    };
                  };
                }
              >;
            };
          }
        ).__p3DemoProof?.cardData ?? {};
      return Object.entries(observed)
        .filter(([key, response]) => {
          const data = response.payload?.data;
          return (
            key.startsWith(id + "/") &&
            response.status === 200 &&
            data?.cardId === key.slice(id.length + 1) &&
            (data.status === "ok" || data.status === "partial") &&
            (data.queriesExecuted ?? 0) > 0
          );
        })
        .map(([key]) => key.slice(id.length + 1))
        .sort();
    }, dashboardId);
  } finally {
    await context.close();
    await checkpoint();
    await testInfo.attach("P3 actual c999 stress", {
      path,
      contentType: "application/json",
    });
  }
  expect(
    samples.browserErrors,
    "No unhandled browser exception during stress",
  ).toHaveLength(0);
  expect(
    samples.failed,
    "See per-preset actual geometry misses in the stress record",
  ).toHaveLength(0);
  expect(
    samples.rendered
      .map(({ observedPreset, profile }) => [observedPreset, profile].join("/"))
      .sort(),
  ).toEqual(
    cases.map(({ preset, profile }) => [preset, profile].join("/")).sort(),
  );
  for (const batch of samples.actualWorkerBatchReplies) {
    expect(batch.status, "Saved Canvas batch transport succeeds").toBe(200);
    expect(
      [...batch.returned].sort(),
      "Each requested saved card gets exactly one response",
    ).toEqual([...batch.requested].sort());
  }
  expect(
    samples.distinctActualWorkerCardReplies,
    "Every querying card supplied a successful actual Card Data response; Text does not query",
  ).toEqual(
    cases
      .map(({ preset }) => preset)
      .filter((preset) => preset !== "text")
      .sort(),
  );
});
