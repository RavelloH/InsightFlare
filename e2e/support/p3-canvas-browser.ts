import {
  expect,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";

import { createDatasetKey } from "../../src/lib/analytics/dataset";
import { getCanvasPreset } from "../../src/lib/custom-dashboards/contract/visualization-v2";
import type { CanvasCardRead } from "../../src/lib/custom-dashboards/server/card-data";
import type {
  P3EvidenceCase,
  P3Fixture,
  P3Manifest,
  P3SemanticEvidence,
  P3VisualEvidence,
} from "./p3-canvas-matrix";

const dimensions = {
  "2": { width: 390, height: 860 },
  "4": { width: 920, height: 900 },
  "6": { width: 1500, height: 980 },
  focus: { width: 1500, height: 980 },
} as const;

const viewData = /^(Data|数据|資料|データ)$/;
const expand = /expand|focus|展开|展開|放大|拡大/i;
const selectors = {
  canvas: "[data-canvas-preset][data-canvas-density]",
  grid: "[data-dashboard-columns]",
  dataNodes:
    "[data-canvas-mark],.recharts-line-curve,.recharts-area-area,.recharts-bar-rectangle,.recharts-scatter-symbol,.recharts-pie-sector,.recharts-radar-polygon,svg rect,svg circle,svg path,svg line,svg polygon,canvas",
};

export function assertP3LocalOrigin(value: string): URL {
  const origin = new URL(value);
  if (
    !["http:", "https:"].includes(origin.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname) ||
    origin.username ||
    origin.password
  ) {
    throw Error("P3 verification is limited to an isolated loopback server");
  }
  return origin;
}

export const p3CardDataPath = (fixture: P3Fixture) =>
  "/api/private/dashboards/" +
  encodeURIComponent(fixture.dashboardId) +
  "?configVersion=2&view=data&cardId=" +
  encodeURIComponent(fixture.cardId);

export async function openP3Dashboard(
  page: Page,
  mode: P3Manifest,
  fixture: P3Fixture,
  profile: P3EvidenceCase["profile"],
) {
  await page.setViewportSize(dimensions[profile]);
  const path =
    "/" +
    (mode.locale ?? "en") +
    "/app/dashboards/" +
    encodeURIComponent(fixture.dashboardId);
  if (new URL(page.url()).pathname !== path) {
    const loaded = await page.goto(path, { waitUntil: "domcontentloaded" });
    expect(loaded?.status(), "Dashboard HTTP response").toBe(200);
  }
  await expect(
    page.locator(selectors.grid),
    "Real responsive dashboard grid",
  ).toHaveAttribute(
    "data-dashboard-columns",
    profile === "focus" ? "6" : profile,
    { timeout: 12_000 },
  );
}

interface DemoProofReply {
  readonly status: number;
  readonly payload: unknown;
}
interface DemoProofWindow {
  readonly dashboard: Record<string, DemoProofReply>;
  readonly cardData: Record<string, DemoProofReply>;
  readonly batches: Array<{
    readonly dashboardId: string;
    readonly requested: readonly string[];
    readonly returned: readonly string[];
    readonly status: number;
  }>;
}

/** Test-only observation of the real built Demo Worker. Never replaces a reply. */
export function installP3DemoWorkerObservation(allowedIds: readonly string[]) {
  const captures: DemoProofWindow = {
    dashboard: Object.create(null) as DemoProofWindow["dashboard"],
    cardData: Object.create(null) as DemoProofWindow["cardData"],
    batches: [],
  };
  const allowed = new Set(allowedIds);
  (window as unknown as { __p3DemoProof?: DemoProofWindow }).__p3DemoProof =
    captures;
  const nativePost = Worker.prototype.postMessage;
  const workerRequests = new WeakMap<
    Worker,
    Map<
      number,
      { dashboardId: string; cardId?: string; batch?: readonly string[] }
    >
  >();
  Worker.prototype.postMessage = function (
    this: Worker,
    ...args: [
      message: unknown,
      transfer?: Transferable[] | StructuredSerializeOptions,
    ]
  ) {
    const request = args[0] as {
      id?: number;
      url?: string;
      method?: string;
    } | null;
    if (
      request &&
      typeof request.id === "number" &&
      typeof request.url === "string" &&
      (!request.method || request.method === "GET")
    ) {
      const url = new URL(request.url, window.location.origin);
      const id = /^\/api\/private\/dashboards\/([A-Za-z0-9_-]{1,64})$/.exec(
        url.pathname,
      )?.[1];
      if (
        url.origin === window.location.origin &&
        id &&
        allowed.has(id) &&
        url.searchParams.get("configVersion") === "2"
      ) {
        const view = url.searchParams.get("view");
        const batch =
          view === "data-batch" ? url.searchParams.getAll("cardId") : undefined;
        const cardId =
          view === "data"
            ? (url.searchParams.get("cardId") ?? undefined)
            : undefined;
        let pending = workerRequests.get(this);
        if (!pending) {
          pending = new Map();
          workerRequests.set(this, pending);
          this.addEventListener(
            "message",
            (
              event: MessageEvent<{
                id?: number;
                result?: { status?: number; payload?: unknown };
              }>,
            ) => {
              const reply = event.data;
              if (typeof reply?.id !== "number") return;
              const requestRef = workerRequests.get(this)?.get(reply.id);
              if (!requestRef) return;
              workerRequests.get(this)?.delete(reply.id);
              // Deliberately omit the Worker state and all unrelated endpoint traffic.
              if (typeof reply.result?.status !== "number") return;
              const data = {
                status: reply.result.status,
                payload: reply.result.payload,
              };
              if (requestRef.batch) {
                const envelope = data.payload as {
                  cards?: Array<{
                    cardId?: unknown;
                    data?: CanvasCardRead;
                    error?: { status?: number };
                  }>;
                } | null;
                const returned: string[] = [];
                for (const entry of envelope?.cards ?? []) {
                  if (
                    typeof entry.cardId !== "string" ||
                    !requestRef.batch.includes(entry.cardId)
                  )
                    continue;
                  returned.push(entry.cardId);
                  captures.cardData[
                    requestRef.dashboardId + "/" + entry.cardId
                  ] = {
                    status: entry.error?.status ?? data.status,
                    payload: { data: entry.data },
                  };
                }
                captures.batches.push({
                  dashboardId: requestRef.dashboardId,
                  requested: requestRef.batch,
                  returned,
                  status: data.status,
                });
              } else if (requestRef.cardId) {
                captures.cardData[
                  requestRef.dashboardId + "/" + requestRef.cardId
                ] = data;
              } else {
                captures.dashboard[requestRef.dashboardId] = data;
              }
            },
          );
        }
        pending.set(request.id, {
          dashboardId: id,
          ...(cardId ? { cardId } : {}),
          ...(batch ? { batch } : {}),
        });
      }
    }
    Reflect.apply(nativePost, this, args);
  };
}

async function readDemoP3Observation(
  page: Page,
  group: "dashboard" | "cardData",
  key: string,
): Promise<DemoProofReply> {
  await expect
    .poll(
      () =>
        page.evaluate(
          ({ group, key }) =>
            (window as unknown as { __p3DemoProof?: DemoProofWindow })
              .__p3DemoProof?.[group][key]?.status ?? null,
          { group, key },
        ),
      {
        message:
          "Capture the actual built Demo Worker reply without replacing it",
        timeout: 6_000,
      },
    )
    .toBe(200);
  const observed = await page.evaluate(
    ({ group, key }) =>
      (window as unknown as { __p3DemoProof?: DemoProofWindow })
        .__p3DemoProof?.[group][key] ?? null,
    { group, key },
  );
  if (!observed) throw Error("Demo Worker response disappeared");
  return observed;
}

export async function verifyP3DemoText(
  page: Page,
  fixture: P3Fixture,
): Promise<P3SemanticEvidence> {
  const observed = await readDemoP3Observation(
    page,
    "dashboard",
    fixture.dashboardId,
  );
  const dashboards = observed.payload as {
    dashboard?: {
      config?: {
        cards?: readonly { id: string; queries?: readonly unknown[] }[];
      };
    };
  };
  const card = dashboards.dashboard?.config?.cards?.find(
    ({ id }) => id === fixture.cardId,
  );
  expect(card, "Persisted Demo content record").toBeTruthy();
  expect(card?.queries).toHaveLength(0);
  const anyRead = await page.evaluate(
    (key) =>
      Boolean(
        (window as unknown as { __p3DemoProof?: DemoProofWindow }).__p3DemoProof
          ?.cardData[key],
      ),
    fixture.dashboardId + "/" + fixture.cardId,
  );
  expect(anyRead, "Rendering content issued no analytics query").toBe(false);
  return {
    source: "content",
    acceptedQueries: 0,
    rejectedQueries: 0,
    datasets: 0,
    rows: 0,
    materializedValues: 0,
    completeness: "not-applicable",
    precision: "not-applicable",
    oracle: fixture.expectedText ? "passed" : "not-run",
    assertions: fixture.expectedText ? 1 : 0,
  };
}

export async function readP3RuntimeData(
  page: Page,
  manifest: P3Manifest,
  fixture: P3Fixture,
): Promise<CanvasCardRead> {
  if (manifest.mode === "demo-worker") {
    const observed = await readDemoP3Observation(
      page,
      "cardData",
      fixture.dashboardId + "/" + fixture.cardId,
    );
    const { data } = observed.payload as { data?: CanvasCardRead };
    if (!data)
      throw Error("Actual Demo Worker did not supply a Card Data payload");
    return data;
  }
  const response = await page.evaluate(async (path) => {
    const r = await fetch(path, {
      credentials: "include",
      cache: "no-store",
      redirect: "manual",
    });
    return {
      status: r.status,
      data:
        r.status === 200
          ? ((await r.json()) as { data: CanvasCardRead }).data
          : null,
    };
  }, p3CardDataPath(fixture));
  expect(response.status, "Authorized same-origin card-data request").toBe(200);
  expect(response.data, "Card Data object").toBeTruthy();
  return response.data!;
}

export function checkP3RuntimeData(
  data: CanvasCardRead,
  row: P3EvidenceCase,
  run: P3Manifest,
  fixture: P3Fixture,
): P3SemanticEvidence {
  expect(data.cardId).toBe(fixture.cardId);
  if (row.preset === "text") {
    expect(data.status, "Text cards do not query analytics").toBe(
      "not_applicable",
    );
    expect(data.queriesExecuted).toBe(0);
    expect(data.datasets).toHaveLength(0);
    return {
      source: "content",
      acceptedQueries: 0,
      rejectedQueries: 0,
      datasets: 0,
      rows: 0,
      materializedValues: 0,
      completeness: "not-applicable",
      precision: "not-applicable",
      oracle: fixture.expectedText ? "passed" : "not-run",
      assertions: fixture.expectedText ? 1 : 0,
    };
  }
  expect(data.status, "Analytics card runtime status").toBe("ok");
  expect(data.transformIssues, "No computation or shape issue").toHaveLength(0);
  const accepted = data.queries.filter((query) => query.status === "ok");
  const rejected = data.queries.filter((query) => query.status === "error");
  expect(
    accepted.length,
    "Must execute a real query rather than placeholder rows",
  ).toBeGreaterThan(0);
  expect(rejected, "No ignored query failures").toHaveLength(0);
  expect(
    data.queriesExecuted,
    "Card read budget respected",
  ).toBeLessThanOrEqual(data.queryLimit);
  expect(data.datasets.length).toBeGreaterThan(0);
  const rows = data.datasets.flatMap((dataset) => dataset.rows);
  const present = rows
    .flatMap((datum) => Object.values(datum.values))
    .filter((value) => value.kind === "value");
  const mock = data.datasets.some(
    ({ metadata }) => metadata.provenance === "mock",
  );
  if (run.mode === "authenticated")
    expect(mock, "Mock data cannot satisfy real auth evidence").toBe(false);
  expect(
    rows.length,
    "Nonempty fixture needed to verify chart",
  ).toBeGreaterThanOrEqual(fixture.minimumRows ?? 1);
  expect(
    present.length,
    "Need actual typed values, including true zero where applicable",
  ).toBeGreaterThan(0);
  const completeness = data.datasets.some(
    ({ metadata }) => metadata.completeness === "partial" || metadata.truncated,
  )
    ? "partial"
    : data.datasets.some(({ metadata }) => metadata.completeness === "unknown")
      ? "unknown"
      : "complete";
  const precision = data.datasets.some(
    ({ metadata }) => metadata.precision === "approximate",
  )
    ? "approximate"
    : data.datasets.some(({ metadata }) => metadata.precision === "unknown")
      ? "unknown"
      : "exact";
  const expected = fixture.oracle ?? [];
  for (const check of expected) {
    const dataset = data.datasets.find((entry) => entry.id === check.datasetId);
    expect(
      dataset,
      "Fixture oracle dataset exists: " + check.datasetId,
    ).toBeTruthy();
    const typedKey = check.key && createDatasetKey(check.key);
    const values = typedKey
      ? dataset?.rows.find(({ key }) => createDatasetKey(key) === typedKey)
          ?.values
      : dataset?.totals;
    expect(
      values?.[check.fieldId],
      "Independent known fixture cell " + check.fieldId,
    ).toEqual(check.expected);
  }
  return {
    source: run.mode,
    acceptedQueries: accepted.length,
    rejectedQueries: rejected.length,
    datasets: data.datasets.length,
    rows: rows.length,
    materializedValues: present.length,
    completeness,
    precision,
    oracle: expected.length ? "passed" : "not-run",
    assertions: expected.length,
  };
}

async function measureP3Geometry(root: Locator) {
  return root.evaluate((element, selector) => {
    const bounds = element.getBoundingClientRect();
    const candidates = Array.from(
      element.querySelectorAll<SVGGeometryElement | HTMLElement>(selector),
    );
    let visibleDataMarks = 0;
    let invalidGeometry = 0;
    for (const candidate of candidates.slice(0, 2048)) {
      if (
        candidate.closest(
          "defs,clipPath,.recharts-cartesian-grid,.recharts-cartesian-axis,.recharts-polar-grid,button",
        )
      )
        continue;
      const parent = candidate.closest("svg");
      if (parent && parent.getBoundingClientRect().width < 40) continue;
      const style = getComputedStyle(candidate);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        Number(style.opacity) === 0
      )
        continue;
      const coordinates = [
        "d",
        "points",
        "x",
        "y",
        "x1",
        "x2",
        "y1",
        "y2",
        "cx",
        "cy",
        "r",
      ]
        .map((attr) => candidate.getAttribute(attr) ?? "")
        .join(" ");
      if (/NaN|Infinity|undefined/.test(coordinates)) {
        invalidGeometry++;
        continue;
      }
      const rect = candidate.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) {
        // Background/axis art doesn't count as data. Only explicit tagged marks,
        // Recharts series classes, or painted nonempty main SVG shapes qualify.
        const series = candidate.matches(
          "[data-canvas-mark],.recharts-line-curve,.recharts-area-area,.recharts-bar-rectangle,.recharts-scatter-symbol,.recharts-pie-sector,.recharts-radar-polygon",
        );
        const painted =
          (style.fill !== "none" && style.fill !== "rgba(0, 0, 0, 0)") ||
          (style.stroke !== "none" && style.stroke !== "rgba(0, 0, 0, 0)");
        if (series || painted || candidate.tagName === "CANVAS")
          visibleDataMarks++;
      }
    }
    // The shared Funnel component renders each data bar as a positioned HTML
    // div next to its formatted rate, not as an SVG rectangle.
    for (const bar of Array.from(
      element.querySelectorAll<HTMLElement>("div.bg-primary[style*='width']"),
    )) {
      const rate = bar.nextElementSibling;
      const geometry = bar.getBoundingClientRect();
      if (
        rate?.tagName === "SPAN" &&
        /[0-9].*[%％]/.test(rate.textContent ?? "") &&
        geometry.width > 0 &&
        geometry.height > 0
      )
        visibleDataMarks++;
    }
    // Ratio segments and waffle squares are filled HTML boxes of the tooltip
    // layer; only one with a size and its series colour is a mark.
    for (const box of Array.from(
      element.querySelectorAll<HTMLElement>(
        "button[data-canvas-tip],span[data-canvas-tip]",
      ),
    )) {
      const geometry = box.getBoundingClientRect();
      const fill = getComputedStyle(box).backgroundColor;
      if (
        geometry.width > 0 &&
        geometry.height > 0 &&
        fill !== "rgba(0, 0, 0, 0)" &&
        fill !== "transparent"
      )
        visibleDataMarks++;
    }
    // A compact funnel is one row per step: a bar, then its rate at the end.
    for (const step of Array.from(
      element.querySelectorAll(
        "[data-funnel-density='compact'] [data-canvas-tip]",
      ),
    )) {
      const bar = step.querySelector<HTMLElement>(
        "div[style*='width']:not([data-canvas-reference])",
      );
      const geometry = bar?.getBoundingClientRect();
      if (
        geometry &&
        geometry.width > 0 &&
        geometry.height > 0 &&
        /[0-9].*[%％]/.test(step.lastElementChild?.textContent ?? "")
      )
        visibleDataMarks++;
    }
    const htmlRows = Array.from(element.querySelectorAll("tbody tr")).filter(
      (n) => n.getBoundingClientRect().height > 0,
    );
    const visibleCohortRates = Array.from(
      element.querySelectorAll("tbody td"),
    ).filter((cell) => {
      const geometry = cell.getBoundingClientRect();
      return (
        geometry.width > 0 &&
        geometry.height > 0 &&
        /[0-9].*[%％]/.test(cell.textContent ?? "")
      );
    }).length;
    const readableDataValues = Array.from(
      element.querySelectorAll("strong,[data-value-state=value],output"),
    ).filter(
      (n) =>
        n.getBoundingClientRect().height > 0 &&
        (n.textContent ?? "").trim().length > 0,
    ).length;
    const browserOverflow = Math.max(
      0,
      document.documentElement.scrollWidth - window.innerWidth,
    );
    return {
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
      visibleDataMarks,
      visibleTableRows: htmlRows.length,
      visibleCohortRates,
      readableDataValues,
      browserOverflow,
      invalidGeometry,
    };
  }, selectors.dataNodes);
}

/** The saved chart name and the draw-as renderer are separate contracts. */
async function assertP3AliasMark(
  root: Locator,
  preset: P3EvidenceCase["preset"],
) {
  await expect
    .poll(
      () =>
        root.evaluate((element, id) => {
          const paths = (selector: string) =>
            Array.from(element.querySelectorAll<SVGPathElement>(selector))
              .filter((path) => {
                const rect = path.getBoundingClientRect();
                return rect.width > 0 && rect.height > 0;
              })
              .map((path) => path.getAttribute("d") ?? "");
          const numbers = (path: string) =>
            (
              path.match(/-?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:e[-+]?[0-9]+)?/gi) ??
              []
            ).map(Number);
          const pairs = (path: string) => {
            const values = numbers(path);
            return values.length % 2 === 0
              ? Array.from({ length: values.length / 2 }, (_, index) => ({
                  x: values[2 * index]!,
                  y: values[2 * index + 1]!,
                }))
              : [];
          };
          const same = (a: number, b: number) => Math.abs(a - b) < 0.02;
          if (id === "step" || id === "slope") {
            const lines = paths(".recharts-line-curve").map(pairs);
            return id === "slope"
              ? lines.length > 1 &&
                  lines.some(
                    ([a, b, ...extra]) =>
                      a &&
                      b &&
                      !extra.length &&
                      !same(a.x, b.x) &&
                      !same(a.y, b.y),
                  )
              : lines.some((points) => {
                  let horizontal = false;
                  let vertical = false;
                  for (let i = 1; i < points.length; i++) {
                    const a = points[i - 1]!;
                    const b = points[i]!;
                    const equalX = same(a.x, b.x);
                    const equalY = same(a.y, b.y);
                    if (!equalX && !equalY) return false;
                    horizontal ||= !equalX && equalY;
                    vertical ||= equalX && !equalY;
                  }
                  return horizontal && vertical;
                });
          }
          if (id === "streamgraph") {
            // Real adjacent stacked layers share an edge; a stream has a
            // moving baseline, unlike an ordinary zero-based stack.
            const layers = paths(".recharts-area-area")
              .map(pairs)
              .filter((points) => points.length >= 6 && points.length % 2 === 0)
              .map((points) => {
                const half = points.length / 2;
                return {
                  upper: points.slice(0, half),
                  lower: points.slice(half).reverse(),
                };
              });
            const bottom = layers[0];
            return (
              bottom !== undefined &&
              bottom.lower.some(({ y }) => !same(y, bottom.lower[0]!.y)) &&
              layers.slice(1).some(
                ({ lower }) =>
                  lower.length === bottom.upper.length &&
                  lower.every(({ x, y }, index) => {
                    const point = bottom.upper[index]!;
                    return same(x, point.x) && same(y, point.y);
                  }),
              )
            );
          }
          if (id === "violin") {
            // The real density mark is mirrored around its centre on both
            // sides; the underlying density curve has no reflected edge.
            return paths('[data-canvas-mark="path"] path').some((path) => {
              const edges =
                /^M([^Q]+)((?:Q[^QL]+)+)L([^Q]+)((?:Q[^QZ]+)+)Z$/.exec(path);
              if (!edges) return false;
              const [, start, upper, end, lower] = edges;
              const axis = numbers(start!)[1];
              const otherAxis = numbers(end!)[1];
              if (
                axis === undefined ||
                otherAxis === undefined ||
                !same(axis, otherAxis)
              )
                return false;
              const points = (edge: string) =>
                edge.split("Q").filter(Boolean).map(numbers);
              const top = points(upper!);
              const bottom = points(lower!).reverse();
              return (
                top.length === bottom.length &&
                top.some(
                  (point) => point[1] !== undefined && point[1] < axis - 0.02,
                ) &&
                top.every(([x, y], index) => {
                  const [mirrorX, mirrorY] = bottom[index] ?? [];
                  return (
                    x !== undefined &&
                    y !== undefined &&
                    mirrorX !== undefined &&
                    mirrorY !== undefined &&
                    same(x, mirrorX) &&
                    same(y + mirrorY, 2 * axis)
                  );
                })
              );
            });
          }
          return false;
        }, preset),
      { message: "Draw-as alias retains its actual chart geometry: " + preset },
    )
    .toBe(true);
}

export async function inspectP3Visual(
  page: Page,
  row: P3EvidenceCase,
  fixture: P3Fixture,
  testInfo: TestInfo,
  capture: boolean,
): Promise<P3VisualEvidence> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(fixture.cardId))
    throw new Error("Unexpected fixture card ID");
  const card = page
    .locator(selectors.grid)
    .locator('[data-card-id="' + fixture.cardId + '"]');
  await expect(card, "Configured real dashboard card variant").toHaveCount(1, {
    timeout: 5_000,
  });
  await expect(
    card,
    "Persisted box footprint matches coverage row",
  ).toHaveAttribute("data-card-size", row.size);
  await card.scrollIntoViewIfNeeded();
  const main = card.locator(selectors.canvas);
  const drawAs = getCanvasPreset(row.preset)?.drawAs;
  const renderer = drawAs?.preset ?? row.preset;
  if (drawAs) {
    await expect(
      card.locator("[data-canvas-preset]:not([data-canvas-density])"),
      "Persisted preset keeps the authored alias, not its renderer",
    ).toHaveAttribute("data-canvas-preset", row.preset);
  }
  await expect(main, "Canvas mounted only when ready").toHaveAttribute(
    "data-canvas-preset",
    renderer,
    { timeout: 6_000 },
  );
  const trigger = card.getByRole("button", { name: expand }).first();
  const focused = row.profile === "focus";
  const gridWidth = focused ? (await measureP3Geometry(main)).width : undefined;
  const dialog = page.getByRole("dialog").last();
  let root = main;
  let screenshot: string | undefined;
  if (focused) {
    await trigger.focus();
    await trigger.press("Enter");
    await expect(dialog).toBeVisible();
    root = dialog.locator(selectors.canvas);
    await expect(root).toHaveAttribute("data-canvas-preset", renderer);
  }
  try {
    if (fixture.expectedText)
      await expect(root).toContainText(fixture.expectedText, {
        timeout: 6_000,
      });
    await expect
      .poll(
        async () => {
          const result = await measureP3Geometry(root);
          if (row.preset === "text")
            return Boolean((await root.innerText()).trim());
          if (row.family === "table") return result.visibleTableRows > 0;
          if (row.family === "cohort")
            return result.visibleTableRows > 0 && result.visibleCohortRates > 0;
          if (row.family === "metric")
            return result.readableDataValues > 0 || result.visibleDataMarks > 0;
          return result.visibleDataMarks > 0;
        },
        {
          message:
            "User-visible data marks or readable data, not a mount-only test",
          timeout: 6_000,
        },
      )
      .toBe(true);
    if (drawAs) await assertP3AliasMark(root, row.preset);
    if (["pie", "donut", "ratio-bar"].includes(row.preset)) {
      // A ratio bar is its coloured HTML segments, each naming its share.
      const marks = root.locator(
        row.preset === "ratio-bar"
          ? "button[data-canvas-tip][aria-label*='%'][style*='background']"
          : ".recharts-pie-sector path[d]",
      );
      await expect
        .poll(
          () =>
            marks.evaluateAll((paths) =>
              paths.some((path) => {
                const rect = path.getBoundingClientRect();
                return rect.width > 1 && rect.height > 1;
              }),
            ),
          {
            message: "Painted sized chart mark, not a chart or series scaffold",
          },
        )
        .toBe(true);
    }
    if (["bubble-matrix", "heatmap", "histogram-2d"].includes(row.preset)) {
      const axes = root.locator(
        `[data-canvas-spatial-axes="${row.preset}"] text`,
      );
      await expect(axes.first(), "Visible field/axis annotation").toBeVisible();
      expect(await axes.count()).toBeGreaterThanOrEqual(4);
      const legend = root.locator(
        `[data-canvas-spatial-legend="${row.preset}"]`,
      );
      await expect(legend, "Visible magnitude/field legend").toBeVisible();
      await expect(legend).not.toHaveText("");
    }
    if (row.preset === "sunburst") {
      if (row.size === "cube" && !focused) {
        // A small tile is the bare chart, so each slice carries its name.
        await expect(
          root.locator(".recharts-pie-sector [aria-label]").first(),
          "Hierarchy slices name their group",
        ).toHaveAttribute("aria-label", /\S+: \S/);
      } else {
        const entry = root
          .locator("[data-canvas-hierarchy-legend] [data-chart-legend-entry]")
          .first();
        await expect(entry, "Visible hierarchy group label").toBeVisible();
        await expect(entry).not.toHaveText("");
      }
    }
    if (row.preset === "geo-map") {
      const legend = root.locator("[data-canvas-geo-measure-legend]");
      await expect(legend, "Visible quantitative theme legend").toBeVisible();
      // One hue sized by value: the legend is its swatch and the measure name.
      const swatch = legend.locator(":scope > span[aria-hidden]");
      await expect(swatch).toHaveCount(1);
      await expect(swatch).toBeVisible();
      await expect(swatch).not.toHaveCSS(
        "background-color",
        "rgba(0, 0, 0, 0)",
      );
      const measure = (await legend.getAttribute("aria-label"))?.trim();
      expect(measure, "Map legend names its measure").toBeTruthy();
      await expect(swatch.locator("+ span")).toHaveText(measure!);
    }
    const measured = await measureP3Geometry(root);
    expect(measured.width).toBeGreaterThan(20);
    expect(measured.height).toBeGreaterThan(20);
    if (gridWidth !== undefined) {
      expect(
        measured.width,
        "Focus renders the same chart in a larger container",
      ).toBeGreaterThan(gridWidth);
    }
    expect(measured.invalidGeometry, "No nonfinite geometry").toBe(0);
    expect(
      measured.browserOverflow,
      "No page horizontal spill; table may scroll inside card",
    ).toBeLessThanOrEqual(2);
    if (capture && row.defaultSize && (row.profile === "6" || focused)) {
      screenshot = "p3-" + row.preset + "-" + row.profile + ".png";
      await root.screenshot({
        path: testInfo.outputPath(screenshot),
        animations: "disabled",
      });
    }
    let accessibleDataTable: P3VisualEvidence["accessibleDataTable"] =
      "not-applicable";
    if (focused && row.preset !== "text") {
      if (row.family !== "table") {
        const data = dialog.getByRole("tab", { name: viewData });
        await data.press("Enter");
        await expect(data).toHaveAttribute("aria-selected", "true");
      }
      const table = root.getByRole("table").first();
      await expect(table).toBeVisible();
      await expect(table.getByRole("row").first()).toBeVisible();
      expect(await table.getByRole("row").count()).toBeGreaterThan(1);
      accessibleDataTable = "passed";
    }
    if (focused) {
      await page.keyboard.press("Escape");
      await expect(dialog).not.toBeVisible();
      await expect(trigger).toBeFocused();
      await expect(card).toHaveAttribute("data-card-size", row.size);
    }
    return {
      observedPreset: renderer,
      profile: row.profile,
      ...measured,
      accessibleDataTable,
      keyboardFocus: focused ? "passed" : "not-applicable",
      ...(screenshot ? { screenshot } : {}),
    };
  } finally {
    if (focused && (await dialog.isVisible()))
      await page.keyboard.press("Escape");
  }
}
