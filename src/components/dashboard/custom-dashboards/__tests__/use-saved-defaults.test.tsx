import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  useCanvasSavedDefaults,
  useShownPeriod,
} from "@/components/dashboard/custom-dashboards/use-saved-defaults";
import {
  DashboardQueryProvider,
  useDashboardQuery,
  useDashboardQueryControls,
} from "@/components/dashboard/shell/dashboard-query-provider";
import { TimeZoneProvider } from "@/components/time-zone-provider";
import type { DashboardConfigV2 } from "@/lib/custom-dashboards/contract/config-v2";
import type { DashboardOpeningReads } from "@/lib/custom-dashboards/route-loader";
import { resolveTimeWindow } from "@/lib/dashboard/query-state";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const defaults = {
  range: { preset: "7d" },
  filterDsl: "",
  scopePreference: "auto",
} as unknown as DashboardConfigV2["defaults"];
const zone = { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
const noSearch = new URLSearchParams();

describe("saved defaults of an opened dashboard", () => {
  let container: HTMLDivElement;
  let root: Root;
  let query: ReturnType<typeof useDashboardQuery>;
  let controls: ReturnType<typeof useDashboardQueryControls>;
  /** Each period for which the cards were allowed to read. */
  let periods: string[];

  function Page({
    opening,
  }: {
    readonly opening: DashboardOpeningReads | null | undefined;
  }) {
    const applied = useRef<string | null>(null);
    const [opened] = useState(useShownPeriod());
    query = useDashboardQuery();
    controls = useDashboardQueryControls();
    const ready = useCanvasSavedDefaults(
      "dashboard",
      defaults,
      noSearch,
      applied,
      opening,
      opened,
    );
    const { from, to, interval } = query.window;
    const period = JSON.stringify([from, to, interval]);
    if (ready && periods.at(-1) !== period) periods.push(period);
    return null;
  }

  const now = Date.now();
  const shell = resolveTimeWindow("30d", now, zone);
  const opening = {
    revision: 1,
    window: resolveTimeWindow("7d", now - 180_000, zone),
    reads: {},
  } as unknown as DashboardOpeningReads;
  const render = (value: DashboardOpeningReads | null | undefined) =>
    act(async () =>
      root.render(
        <TimeZoneProvider>
          <DashboardQueryProvider initialWindow={shell}>
            <Page opening={value} />
          </DashboardQueryProvider>
        </TimeZoneProvider>,
      ),
    );

  beforeEach(() => {
    localStorage.clear();
    periods = [];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("shows the period that the server has read, once it is known", async () => {
    await render(undefined);
    expect(query.window).toEqual(shell);
    expect(periods).toEqual([]);
    await render(opening);
    expect(query.window).toEqual(opening.window);
    expect(periods).toHaveLength(1);
  });

  it("applies the saved range when nothing was read ahead", async () => {
    await render(null);
    expect(query.range).toBe("7d");
  });

  it("keeps a range that the viewer picks first, and reads it once", async () => {
    await render(undefined);
    await act(async () => controls.setRange("24h"));
    // Nothing that is still on its way can be of use.
    expect(periods).toHaveLength(1);
    const picked = query.window;
    expect(picked.preset).toBe("24h");
    await render(opening);
    expect(query.window).toEqual(picked);
    expect(periods).toHaveLength(1);
  });

  it("keeps a custom range that the viewer picks first", async () => {
    await render(undefined);
    await act(async () =>
      controls.setCustomRange({ from: now - 90_000_000, to: now - 3_600_000 }),
    );
    const picked = query.window;
    await render(null);
    expect(query.window).toEqual(picked);
    expect(query.range).toBe("custom");
  });

  it("uses what was read ahead when the viewer picks the saved range", async () => {
    await render(undefined);
    await act(async () => controls.setRange("7d"));
    expect(periods).toEqual([]);
    await render(opening);
    expect(query.window).toEqual(opening.window);
    expect(periods).toHaveLength(1);
  });

  it("keeps an interval picked for the saved range", async () => {
    await render(undefined);
    await act(async () => controls.setRange("7d"));
    await act(async () => controls.setInterval("week"));
    await render(opening);
    expect(query.range).toBe("7d");
    expect(query.window.interval).toBe("week");
    expect(periods).toHaveLength(1);
  });

  it("lets the viewer change the range later", async () => {
    await render(opening);
    await act(async () => controls.setRange("90d"));
    await render(opening);
    expect(query.range).toBe("90d");
  });
});
