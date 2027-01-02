import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  buildRetentionCurve,
  buildRetentionTrend,
  createRetentionMetricItems,
  formatRetentionChange,
  retentionAverageAt,
  retentionCellAt,
  retentionCellStyle,
  RetentionChart,
  retentionComparisonChange,
  retentionKeyPeriods,
  RetentionMatrix,
  retentionMatrixContract,
  retentionMatrixFixtures,
  type RetentionMatrixProps,
  retentionPeriodLabel,
  RetentionStateCard,
  retentionTrendPeriods,
  toggleRetentionCohort,
} from "@insightflare/product-ui/retention";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { RiRepeat2Line } from "@remixicon/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// happy-dom cannot cancel native animations; motion falls back to JS animations without WAAPI.
vi.hoisted(() => {
  Reflect.deleteProperty(Element.prototype, "animate");
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

async function render(element: React.ReactNode) {
  await act(async () => {
    root.render(<LayerManagerProvider>{element}</LayerManagerProvider>);
    await Promise.resolve();
  });
}

const ready = retentionMatrixFixtures[0].props;
const loading = retentionMatrixFixtures[1].props;
const comparison = retentionMatrixFixtures[2].props;
const UNAVAILABLE = ready.labels.unavailableCell;

describe("RetentionMatrix", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("renders headers, cohorts, period columns, and legend", async () => {
    await render(<RetentionMatrix {...ready} />);
    const text = container.textContent ?? "";
    expect(text).toContain("Retention Matrix");
    expect(text).toContain("Cohort date");
    expect(text).toContain("Cohort size");
    expect(text).toContain("Initial");
    expect(text).toContain("Period 3");
    expect(text).toContain("Overall retention");
    expect(text).toContain("May 4");
    expect(text).toContain("100%");
    expect(text).toContain("Low");
    expect(text).toContain("High");
  });

  it("marks only the actual local cohort bucket without changing cell layout", async () => {
    const first = ready.viewModel.cohorts[0];
    const zone = "Asia/Tokyo";
    const bucket = Date.parse("2026-05-03T15:00:00Z");
    const viewModel = {
      ...ready.viewModel,
      cohorts: [
        { ...first, bucket },
        { ...first, bucket: bucket + 86400000, label: "May 5" },
      ],
    };
    const props = {
      ...ready,
      viewModel,
      annotationWindow: {
        from: bucket,
        to: bucket + 2 * 86400000,
        interval: "day" as const,
        timeZone: zone,
      },
      annotations: [
        { id: "release", title: "Release", occurredAt: bucket + 3600000 },
        { id: "incident", title: "Incident", occurredAt: bucket + 7200000 },
        { id: "outside", title: "Outside", occurredAt: bucket - 1 },
      ],
    };
    await render(<RetentionMatrix {...props} />);
    const rows = container.querySelectorAll("[data-retention-annotations]");
    expect(rows).toHaveLength(1);
    expect(rows[0].getAttribute("data-retention-annotations")).toBe("2");
    expect(
      rows[0]
        .querySelector("[data-annotation-trigger]")
        ?.getAttribute("aria-label"),
    ).toContain("Release");
    expect(
      rows[0]
        .querySelector("[data-annotation-trigger]")
        ?.getAttribute("aria-label"),
    ).not.toContain("Outside");
    expect(rows[0].querySelectorAll("td")).toHaveLength(first.cells.length + 1);
  });

  it("does not render annotations in comparison matrices", async () => {
    const bucket = comparison.viewModel.cohorts[0].bucket;
    await render(
      <RetentionMatrix
        {...comparison}
        annotations={[{ id: "a", title: "Release", occurredAt: bucket }]}
        annotationWindow={{
          from: bucket,
          to: bucket + 86400000,
          interval: "day",
          timeZone: "UTC",
        }}
      />,
    );
    expect(container.querySelector("[data-retention-annotations]")).toBeNull();
  });

  it("marks cohorts that have not reached a period as unavailable", async () => {
    await render(<RetentionMatrix {...ready} />);
    const unavailable = container.querySelectorAll(
      `div[aria-label="${UNAVAILABLE}"]`,
    );
    expect(unavailable.length).toBeGreaterThan(0);
    expect(unavailable[0]?.className).toContain("border-dashed");
  });

  it("describes a retention cell in its accessible label", async () => {
    await render(<RetentionMatrix {...ready} />);
    const firstCell = container.querySelector(
      'tbody button[aria-label^="Cohort date:"]',
    );
    const label = firstCell?.getAttribute("aria-label") ?? "";
    expect(label).toContain("Cohort date: May 4");
    expect(label).toContain("Cohort size:");
    expect(label).toContain("Retention:");
  });

  it("selects periods and cohorts and can show counts", async () => {
    const onSelectPeriod = vi.fn();
    const onToggleCohort = vi.fn();
    const first = ready.viewModel.cohorts[0]!;
    await render(
      <RetentionMatrix
        {...ready}
        valueMode="count"
        selectedPeriod={1}
        selectedCohorts={[first.bucket]}
        onSelectPeriod={onSelectPeriod}
        onToggleCohort={onToggleCohort}
      />,
    );
    const pressed = container.querySelectorAll<HTMLButtonElement>(
      'button[aria-pressed="true"]',
    );
    expect(pressed).toHaveLength(2);
    await act(async () => {
      pressed[0]?.click();
      pressed[1]?.click();
    });
    expect(onSelectPeriod).toHaveBeenCalledWith(1);
    expect(onToggleCohort).toHaveBeenCalledWith(first.bucket);
    const cell = container.querySelector('tbody button[aria-label^="Cohort"]');
    expect(cell?.textContent).toBe(
      new Intl.NumberFormat("en-US").format(first.cells[0]!.visitors),
    );
  });

  it("replaces the cohort rows with a skeleton while loading", async () => {
    await render(<RetentionMatrix {...loading} />);
    expect(container.textContent).toContain("Retention Matrix");
    expect(container.textContent).not.toContain("May 4");
    expect(
      container.querySelector("[aria-hidden='true'] table"),
    ).not.toBeNull();
  });

  it("renders paired current and comparison bands", async () => {
    await render(<RetentionMatrix {...comparison} />);
    expect(container.textContent).toContain("Previous period");
    expect(container.textContent).toContain("Current period");
    expect(
      container.querySelectorAll('button[aria-label^="Current period:"]')
        .length,
    ).toBeGreaterThan(0);
    expect(
      container.querySelectorAll('button[aria-label^="Previous period:"]')
        .length,
    ).toBeGreaterThan(0);
  });

  it("falls back to a generic comparison label", async () => {
    const props: RetentionMatrixProps = {
      ...comparison,
      comparisonLabel: undefined,
    };
    await render(<RetentionMatrix {...props} />);
    expect(container.textContent).toContain("Comparison");
  });

  it("renders localized labels supplied by the caller", async () => {
    await render(
      <RetentionMatrix
        {...ready}
        labels={{
          ...ready.labels,
          matrixTitle: "留存矩阵",
          legendLow: "低",
          periodZero: "初始",
          periodLabel: "第 {n} 期",
        }}
      />,
    );
    const text = container.textContent ?? "";
    expect(text).toContain("留存矩阵");
    expect(text).toContain("初始");
    expect(text).toContain("第 2 期");
    expect(text).not.toContain("Retention Matrix");
  });

  it("renders every contract fixture", () => {
    for (const fixture of retentionMatrixFixtures) {
      expect(retentionMatrixContract.renderFixture(fixture.id)).not.toBeNull();
    }
    expect(retentionMatrixContract.renderFixture("missing")).toBeNull();
  });
});

describe("RetentionStateCard", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("renders the title, subtitle, and icon", async () => {
    await render(
      <RetentionStateCard
        title="Not enough data"
        subtitle="Use a wider range."
        icon={RiRepeat2Line}
      />,
    );
    expect(container.textContent).toContain("Not enough data");
    expect(container.textContent).toContain("Use a wider range.");
    expect(container.querySelector("svg")).not.toBeNull();
  });
});

describe("createRetentionMetricItems", () => {
  const { viewModel, labels } = ready;
  const build = (
    overrides: Partial<Parameters<typeof createRetentionMetricItems>[0]> = {},
  ) =>
    createRetentionMetricItems({
      locale: "en-US",
      labels,
      viewModel,
      comparisonLabel: "Previous period",
      granularity: "week",
      ...overrides,
    });

  it("shows starting visitors and the key periods", () => {
    const items = build();
    expect(items.map((item) => item.id)).toEqual([
      "visitors",
      "period-1",
      "period-4",
      "period-5",
    ]);
    expect(items[0]?.detail).toContain(labels.cohortsMetric);
    expect(items[1]?.detail).toContain(labels.eligibleVisitors);
    // Six weekly cohorts have no eighth week, so the farthest one stands in.
    expect(items[3]?.value).not.toBe("--");
    expect(items.every((item) => item.change === undefined)).toBe(true);
    expect(items.every((item) => item.loading === false)).toBe(true);
  });

  it("shows comparison values and change rates when comparing", () => {
    const items = build({
      comparisonViewModel: comparison.comparisonViewModel?.comparison,
      loading: true,
    });
    expect(items[1]?.detail).toContain("Previous period: ");
    expect(items[1]?.change?.value).toMatch(/^[+-]\d+\.\d%$/);
    expect(items.every((item) => item.loading)).toBe(true);
  });
});

describe("retention chart model", () => {
  const { viewModel } = ready;
  const [first, second] = viewModel.cohorts;

  it("draws the overall curve and the selected cohorts", () => {
    const curve = buildRetentionCurve(viewModel, null, [first!.bucket]);
    expect(curve.series.map((series) => series.kind)).toEqual([
      "overall",
      "cohort",
    ]);
    expect(curve.rows[1]?.points.overall).toMatchObject({
      base: viewModel.periodAverages[1]?.base,
      rate: viewModel.periodAverages[1]?.rate,
    });
    expect(curve.rows[1]?.points[`cohort${first!.bucket}`]?.visitors).toBe(
      first!.cells[1]?.visitors,
    );
  });

  it("leaves unfinished and unreached periods out", () => {
    const partial = {
      ...viewModel,
      cohorts: [
        {
          ...first!,
          cells: first!.cells.map((cell) => ({ ...cell, partial: true })),
        },
        second!,
      ],
    };
    const trend = buildRetentionTrend(partial, null, [1, 30]);
    expect(trend.rows[0]?.points.period1).toBeNull();
    expect(trend.rows[1]?.points.period1).not.toBeNull();
    expect(trend.rows[1]?.points.period30).toBeNull();
  });

  it("pairs both sides of a comparison", () => {
    const paired = comparison.comparisonViewModel!;
    const curve = buildRetentionCurve(paired.current, paired, []);
    expect(curve.series.map((series) => series.key)).toEqual([
      "overall",
      "overallComparison",
    ]);
    const trend = buildRetentionTrend(paired.current, paired, [1]);
    expect(trend.rows).toHaveLength(paired.rows.length);
    expect(trend.rows[0]?.points.period1Comparison).not.toBeNull();
    expect(trend.rows[0]?.comparisonLabel).toBeDefined();
  });

  it("picks key periods and keeps at most three cohorts", () => {
    expect(retentionKeyPeriods("day", 90)).toEqual([1, 7, 30]);
    expect(retentionKeyPeriods("day", 29)).toEqual([1, 7, 29]);
    expect(retentionKeyPeriods("day", 6)).toEqual([1, 3, 6]);
    expect(retentionKeyPeriods("day", 1)).toEqual([1, 7, 30]);
    expect(retentionKeyPeriods("hour", 22)).toEqual([1, 6, 22]);
    expect(retentionKeyPeriods("minute", 0)).toEqual([1, 15, 60]);
    expect(retentionKeyPeriods("month", 5)).toEqual([1, 3, 5]);
    expect(retentionTrendPeriods("week", 2, 10)).toEqual([1, 4, 8, 2]);
    expect(retentionTrendPeriods("week", 4, 10)).toEqual([1, 4, 8]);
    expect(toggleRetentionCohort([1, 2, 3], 4)).toEqual([2, 3, 4]);
    expect(toggleRetentionCohort([1, 2], 1)).toEqual([2]);
  });
});

describe("RetentionChart", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("titles each view and offers to clear the selected cohorts", async () => {
    const onClearCohorts = vi.fn();
    const props = {
      locale: "en-US",
      labels: ready.labels,
      viewModel: ready.viewModel,
      granularity: "week",
      view: "curve" as const,
      onViewChange: vi.fn(),
      valueMode: "rate" as const,
      onValueModeChange: vi.fn(),
      selectedPeriod: null,
      selectedCohorts: [ready.viewModel.cohorts[0]!.bucket],
      onClearCohorts,
    };
    await render(<RetentionChart {...props} />);
    expect(container.textContent).toContain(ready.labels.curveTitle);
    const clear = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === ready.labels.clearSelection,
    );
    await act(async () => clear?.click());
    expect(onClearCohorts).toHaveBeenCalledOnce();

    await render(<RetentionChart {...props} view="trend" />);
    expect(container.textContent).toContain(ready.labels.trendTitle);
    expect(container.textContent).not.toContain(ready.labels.clearSelection);

    // Loading keeps the chart in place under a spinner.
    await render(<RetentionChart {...props} loading />);
    expect(container.querySelector('[data-slot="chart"]')).not.toBeNull();
    expect(container.querySelector('[data-slot="skeleton"]')).toBeNull();
  });
});
