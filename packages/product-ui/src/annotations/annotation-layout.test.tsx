import { renderToStaticMarkup } from "react-dom/server";
import { LayerManagerProvider } from "@insightflare/ui/layer-manager";
import { describe, expect, it } from "vitest";

import {
  annotationBucketIndex,
  layoutAnnotationLabels,
  layoutAnnotationMarks,
} from "./annotation-layout";
import { ChartAnnotationLayer } from "./chart-annotation-layer";

const range = { from: 100, to: 400 };
const plot = { left: 20, top: 10, width: 300, height: 180 };
const items = [
  { id: "outside", occurredAt: 99, title: "Outside" },
  { id: "a", occurredAt: 100, title: "Release" },
  { id: "b", occurredAt: 199, title: "Incident" },
  { id: "c", occurredAt: 200, title: "Recovery" },
  { id: "end", occurredAt: 400, title: "End" },
];
describe("chart annotation layout", () => {
  it("uses exclusive bucket ends and handles downsampled groups", () => {
    expect(
      [100, 199, 200, 399, 400].map((time) =>
        annotationBucketIndex([200, 400], time),
      ),
    ).toEqual([0, 0, 1, 1, -1]);
    expect(
      layoutAnnotationMarks(
        items,
        range,
        plot,
        (t) => [50, 200][annotationBucketIndex([200, 400], t)],
      ),
    ).toEqual([
      { x: 50, items: [items[1], items[2]] },
      { x: 200, items: [items[3]] },
    ]);
  });
  it("clusters dense marks without changing coordinates or admitting out-of-range items", () => {
    const clustered = layoutAnnotationMarks(
      items,
      range,
      plot,
      (t) => 50 + t / 100,
    );
    expect(clustered).toHaveLength(1);
    expect(clustered[0].items.map((x) => x.id)).toEqual(["a", "b", "c"]);
    expect(
      layoutAnnotationMarks(items, range, { ...plot, width: 0 }, () => 50),
    ).toEqual([]);
  });
  it("renders actual plot boundaries, neutral lines and accessible rotated text", () => {
    const scale = Object.assign((v: number) => (v === 100 ? 20 : 170), {
      bandwidth: () => 150,
    });
    const html = renderToStaticMarkup(
      <LayerManagerProvider>
        <svg>
          <ChartAnnotationLayer
            annotations={items}
            range={range}
            offset={plot}
            categories={[100, 200]}
            bucketEnds={[200, 400]}
            xAxisMap={{ "0": { scale } }}
          />
        </svg>
      </LayerManagerProvider>,
    );
    expect(html).toContain('x1="95"');
    expect(html).toContain('y1="10"');
    expect(html).toContain('y2="190"');
    expect(html).toContain('stroke-dasharray="3 4"');
    expect(html).toContain("rotate(90)");
    expect(html).toContain('data-annotation-count="2"');
    expect(html).toContain("Release");
    expect(html).not.toContain("Outside");
  });
  it("uses actual continuous coordinates without snapping to buckets", () => {
    const html = renderToStaticMarkup(
      <LayerManagerProvider>
        <svg>
          <ChartAnnotationLayer
            annotations={items}
            range={range}
            offset={plot}
            numeric
            xAxisMap={{ "0": { scale: (v: number) => 20 + (v - 100) } }}
          />
        </svg>
      </LayerManagerProvider>,
    );
    expect(html).toContain('x1="20"');
    expect(html).toContain('x1="119"');
    expect(html).not.toContain("Outside");
    expect(html).not.toContain("End");
  });
  it("does not place missing-bucket events in the next visible category", () => {
    const html = renderToStaticMarkup(
      <LayerManagerProvider>
        <svg>
          <ChartAnnotationLayer
            annotations={items}
            range={range}
            offset={plot}
            categories={[100, 300]}
            bucketStarts={[100, 300]}
            bucketEnds={[150, 400]}
            xAxisMap={{ "0": { scale: (v: number) => v / 2 } }}
          />
        </svg>
      </LayerManagerProvider>,
    );
    expect(html).toContain("Release");
    expect(html).not.toContain("Incident");
    expect(html).not.toContain("Recovery");
  });
  it("hides colliding opposing vertical labels while preserving accessible markers", () => {
    const narrowPlot = { left: 20, top: 10, width: 280, height: 180 };
    const denseAnnotations = [
      { id: "first", occurredAt: 260, title: "Promo launch" },
      { id: "second", occurredAt: 295, title: "Pricing update" },
    ];
    const marks = layoutAnnotationMarks(
      denseAnnotations,
      range,
      narrowPlot,
      (t) => t,
    );
    expect(marks).toHaveLength(2);
    const placements = layoutAnnotationLabels(marks, narrowPlot);
    expect(placements).toEqual([
      { labelOnLeft: false, showLabel: true },
      { labelOnLeft: true, showLabel: false },
    ]);

    const html = renderToStaticMarkup(
      <LayerManagerProvider>
        <svg>
          <ChartAnnotationLayer
            annotations={denseAnnotations}
            range={range}
            offset={narrowPlot}
            numeric
            xAxisMap={{ "0": { scale: (v: number) => v } }}
          />
        </svg>
      </LayerManagerProvider>,
    );
    expect(html).toContain('x1="260"');
    expect(html).toContain('x1="295"');
    expect(html).toContain('aria-label="Promo launch"');
    expect(html).toContain('aria-label="Pricing update"');
    expect(html.match(/<text /g)).toHaveLength(1);
  });
  it("groups closer marks on narrow plots", () => {
    const narrowPlot = { left: 20, top: 10, width: 280, height: 180 };
    const closeAnnotations = [
      { id: "first", occurredAt: 120, title: "First" },
      { id: "second", occurredAt: 138, title: "Second" },
    ];
    const narrowMarks = layoutAnnotationMarks(
      closeAnnotations,
      range,
      narrowPlot,
      (t) => t,
    );
    expect(narrowMarks).toHaveLength(1);
    expect(narrowMarks[0].items.map((x) => x.id)).toEqual(["first", "second"]);

    const widePlot = { left: 20, top: 10, width: 600, height: 180 };
    const wideMarks = layoutAnnotationMarks(
      closeAnnotations,
      range,
      widePlot,
      (t) => t,
    );
    expect(wideMarks).toHaveLength(2);
  });
});
