import { writeFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";

import { assertP3LocalOrigin } from "./support/p3-canvas-browser";

const dashboard = "00000000-0000-4000-8000-00000000c998";

interface BatchTrace {
  readonly request: string;
  readonly providerExecutions: number;
  readonly cards: readonly {
    readonly cardId: string;
    readonly data?: {
      readonly status: string;
      readonly datasets: readonly {
        readonly id: string;
        readonly rows: readonly unknown[];
      }[];
    };
  }[];
}

type ObservedWindow = Window & { readonly canvasPoolEvidence: BatchTrace[] };

test("P3 R04 visibly reads independent projections with one fact execution per load, refresh and range", async ({
  page,
  baseURL,
}, info) => {
  test.skip(
    process.env.INSIGHTFLARE_P3_POOL_DEMO !== "1",
    "Opt-in isolated built Demo fixture",
  );
  assertP3LocalOrigin(baseURL ?? "");
  await page.setViewportSize({ width: 1500, height: 980 });
  await page.addInitScript((id) => {
    const traces: BatchTrace[] = [];
    Object.defineProperty(window, "canvasPoolEvidence", { value: traces });
    const nativePost = Worker.prototype.postMessage;
    const workers = new WeakMap<Worker, Map<number, string>>();
    Worker.prototype.postMessage = function (
      this: Worker,
      ...args: [unknown, (Transferable[] | StructuredSerializeOptions)?]
    ) {
      const request = args[0] as { id?: number; url?: string } | null;
      if (typeof request?.id === "number" && typeof request.url === "string") {
        const url = new URL(request.url, location.origin);
        if (
          url.pathname === "/api/private/dashboards/" + id &&
          url.searchParams.get("view") === "data-batch"
        ) {
          let expected = workers.get(this);
          if (!expected) {
            expected = new Map();
            workers.set(this, expected);
            this.addEventListener(
              "message",
              (
                event: MessageEvent<{
                  id?: number;
                  result?: {
                    status: number;
                    payload: {
                      cards?: BatchTrace["cards"];
                      diagnostics?: { providerExecutions: number };
                    };
                  };
                }>,
              ) => {
                const { id: reply, result } = event.data;
                // Progressive batch items precede the final reply for this id.
                if ("partial" in event.data) return;
                const sent =
                  reply === undefined
                    ? undefined
                    : workers.get(this)?.get(reply);
                if (sent === undefined) return;
                workers.get(this)?.delete(reply!);
                if (
                  result?.status === 200 &&
                  result.payload.cards &&
                  result.payload.diagnostics
                )
                  traces.push({
                    request: sent,
                    ...result.payload.diagnostics,
                    cards: result.payload.cards,
                  });
              },
            );
          }
          expected.set(request.id, url.search);
        }
      }
      Reflect.apply(nativePost, this, args);
    };
  }, dashboard);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const response = await page.goto("/en/app/dashboards/" + dashboard, {
    waitUntil: "domcontentloaded",
  });
  expect(response?.status()).toBe(200);
  const runs = () =>
    page.evaluate(
      () => (window as unknown as ObservedWindow).canvasPoolEvidence,
    );
  const assertWave = async (number: number) => {
    await expect
      .poll(async () => (await runs()).length, { timeout: 16_000 })
      .toBe(number);
    const trace = (await runs())[number - 1]!;
    expect(trace.providerExecutions).toBe(1);
    expect(new URLSearchParams(trace.request).getAll("cardId").sort()).toEqual([
      "area",
      "line",
    ]);
    const line = trace.cards.find(({ cardId }) => cardId === "line")?.data;
    const area = trace.cards.find(({ cardId }) => cardId === "area")?.data;
    expect(line?.status).toBe("ok");
    expect(area?.status).toBe("ok");
    expect(line?.datasets.map(({ id }) => id)).toEqual(["q"]);
    expect(area?.datasets.map(({ id }) => id)).toEqual([
      "only-this-card",
      "sorted-local",
    ]);
    expect(line?.datasets[0]?.rows.length).toBeGreaterThan(0);
    expect(area?.datasets[0]?.rows).toEqual(line?.datasets[0]?.rows);
    expect(area?.datasets[1]?.rows).toEqual(line?.datasets[0]?.rows);
    return JSON.parse(new URLSearchParams(trace.request).get("timeRange")!);
  };
  const original = await assertWave(1);
  await expect(
    page.locator('[data-canvas-preset="line"] .recharts-line'),
  ).toBeVisible();
  await expect(
    page.locator('[data-canvas-preset="area"] .recharts-area'),
  ).toBeVisible();
  await page.getByRole("button", { name: "Auto-refresh", exact: true }).click();
  await page
    .getByRole("menuitem", { name: "Refresh now", exact: true })
    .click();
  const refreshed = await assertWave(2);
  expect(refreshed).not.toEqual(original);
  await page.getByRole("button", { name: "Last 7 days", exact: true }).click();
  await page
    .getByRole("menuitemradio", { name: "Last 30 days", exact: true })
    .click();
  const moved = await assertWave(3);
  expect(moved.from).not.toBe(refreshed.from);
  expect(errors).toEqual([]);
  await writeFile(
    info.outputPath("p3-canvas-pooling-trace.json"),
    JSON.stringify(await runs(), null, 2),
  );
});
