import { lazy, Suspense, useEffect } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Spinner } from "@insightflare/ui/spinner";

import {
  Growing,
  Row,
} from "@/components/dashboard/custom-dashboards/canvas-editor-motion";
import { type CardSketch, cardSketches } from "@/lib/ai/answer-parts";
import type { AnswerCard, ConversationTurn } from "@/lib/ai/conversations";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import { cn } from "@/lib/utils";

/** The panel is on every page, so the charts load with the first card. */
const loadCardView = () => import("./answer-card-view");
const AnswerCardView = lazy(() =>
  loadCardView().then(({ AnswerCardView }) => ({ default: AnswerCardView })),
);

/** Two columns in the panel and four on the page. A wide card fills the row. */
const CELLS: Record<Exclude<CardSize, "cube">, string> = {
  fat: "col-span-2 h-56 @xl:col-span-4 @xl:h-60",
  tall: "col-span-2 h-80",
  bigCube: "col-span-2 h-80 @xl:col-span-4 @xl:h-96",
};
const cubeCell = (cubes: number) =>
  cn(
    "h-44",
    cubes === 1 && "col-span-2 @xl:col-span-4",
    cubes === 1
      ? ""
      : cubes % 3 === 0 || cubes % 4 === 0
        ? "@xl:col-span-1"
        : "@xl:col-span-2",
    // Three share a row of four better when the last one is wider.
    cubes % 3 === 0 && "last:@xl:col-span-2 max-@xl:last:col-span-2",
  );

/** The place of a card that is still on its way. */
function CardFrame({ title }: { title: string }) {
  useEffect(() => {
    loadCardView().catch(() => {
      // It is loaded again with the card.
    });
  }, []);
  return (
    <div className="flex size-full flex-col border border-foreground/10 bg-card">
      <p className="truncate px-4 pt-2.5 text-xs text-muted-foreground">
        {title}
      </p>
      <div className="flex flex-1 items-center justify-center">
        <Spinner className="size-5 text-muted-foreground" />
      </div>
    </div>
  );
}

export function AnswerCards({
  ids,
  turn,
}: {
  ids: readonly string[];
  turn: ConversationTurn;
}) {
  const running = turn.status === "running";
  const sketches = running
    ? cardSketches(turn.steps)
    : new Map<string, CardSketch>();
  const cells = ids.flatMap((id) => {
    const card = turn.cards.find((item) => item.id === id);
    // One that the model named without making it is not worth a word.
    if (!card && !running) return [];
    const sketch = sketches.get(id) ?? { title: "", size: "fat" as const };
    return [{ id, card, size: card?.size ?? sketch.size, title: sketch.title }];
  });
  if (cells.length === 0) return null;
  const cubes = cells.filter(({ size }) => size === "cube").length;
  return (
    <Growing className="@container">
      <div className="grid grid-flow-row-dense grid-cols-2 gap-3 @xl:grid-cols-4">
        {cells.map(({ id, card, size, title }) => (
          <div
            key={id}
            data-answer-card={id}
            className={cn(
              "min-w-0",
              size === "cube" ? cubeCell(cubes) : CELLS[size],
            )}
          >
            <Row id="cell" className="h-full">
              <AutoTransition
                initial={false}
                transitionKey={card ? "card" : "frame"}
                duration={0.18}
                className="h-full"
              >
                {card ? (
                  <Suspense fallback={<CardFrame title={card.card.title} />}>
                    <AnswerCardView
                      item={card satisfies AnswerCard}
                      // Alone it has the whole row, with room for a legend.
                      wide={size === "cube" && cubes === 1}
                    />
                  </Suspense>
                ) : (
                  <CardFrame title={title} />
                )}
              </AutoTransition>
            </Row>
          </div>
        ))}
      </div>
    </Growing>
  );
}
