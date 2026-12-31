/** The figures suggested for one event, and what has to be known for them. */
import { type ReactNode, useState } from "react";
import { Button } from "@insightflare/ui/button";
import { Checkbox } from "@insightflare/ui/checkbox";
import { Label } from "@insightflare/ui/label";
import { RadioGroup, RadioGroupItem } from "@insightflare/ui/radio-group";
import { RiAddLine, RiCloseLine, RiEditLine } from "@remixicon/react";

import type { CanvasCardSelection } from "@/lib/custom-dashboards/contract/canvas-http";
import { newEditorId } from "@/lib/custom-dashboards/editor/draft";
import type { GuidedFields } from "@/lib/custom-dashboards/presets/guided";
import {
  cutText,
  fieldName,
  metricLabels,
  metricProblemText,
  metricTitle,
} from "@/lib/custom-dashboards/presets/metric-text";
import {
  type CompiledMetric,
  compileMetric,
} from "@/lib/custom-dashboards/presets/metrics";
import {
  answerOf,
  type Answers,
  daily,
  isAnswered,
  ONE_UNIT,
  type Question,
  questionsOf,
  type Suggestion,
  suggestMetrics,
} from "@/lib/custom-dashboards/presets/suggestions";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { MetricDialog, type WrittenMetric } from "./metric-dialog";

interface Row {
  readonly id: string;
  readonly title: string;
  /** The titles of its further cards. */
  readonly further: readonly string[];
  readonly cards: readonly CompiledMetric[];
  readonly problem?: string;
  /** Says that a card holds only part of its groups. */
  readonly cut?: string;
  readonly open: boolean;
  readonly chosen: boolean;
  readonly written: WrittenMetric;
  readonly own: boolean;
  readonly repeated?: Suggestion["repeated"];
}

export interface MetricPlan {
  readonly eventKey: string;
  readonly rows: readonly Row[];
  readonly questions: readonly Question[];
  readonly answers: Answers;
  /** The cards of every chosen figure. */
  readonly cards: readonly CompiledMetric[];
  readonly answer: (id: string, values: readonly string[]) => void;
  readonly choose: (id: string, chosen: boolean) => void;
  /** Changes a figure, or adds one under an id that is not there yet. */
  readonly write: (id: string, written: WrittenMetric) => void;
  readonly remove: (id: string) => void;
}

interface Said {
  readonly answers: Answers;
  readonly chosen: Readonly<Record<string, boolean>>;
  /** Figures that were changed or added, by id. */
  readonly written: Readonly<Record<string, WrittenMetric>>;
}
const NOTHING: Said = { answers: {}, chosen: {}, written: {} };

/** Keeps what was said about each event while others are looked at. */
export function useMetricPlan({
  siteId,
  eventKey,
  read,
  messages,
}: {
  readonly siteId: string;
  readonly eventKey: string;
  readonly read: GuidedFields | undefined;
  readonly messages: AppMessages;
}): MetricPlan {
  const copy = messages.customAnalyses.metric;
  const [events, setEvents] = useState<Readonly<Record<string, Said>>>({});
  const said = events[eventKey] ?? NOTHING;
  const say = (next: (said: Said) => Said) =>
    setEvents((current) => ({
      ...current,
      [eventKey]: next(current[eventKey] ?? NOTHING),
    }));
  const suggestions = read
    ? suggestMetrics({ eventKey, ...read, answers: said.answers })
    : [];
  const compile = ({ metric, typed, others }: WrittenMetric) =>
    compileMetric({
      siteId,
      eventKey,
      fields: [...(read?.fields ?? []), ...typed],
      metric,
      labels: metricLabels(metric, copy),
      others,
    });
  const rowOf = (
    id: string,
    metrics: readonly WrittenMetric[],
    rest: Pick<Row, "open" | "own" | "repeated">,
  ): Row => {
    const made = metrics.map((written) => ({
      title: metricTitle(written.metric, copy),
      card: compile(written),
    }));
    const [first, ...further] = made;
    const usable = !rest.open && first!.card.ok;
    const cards = made.flatMap(({ card }) => (card.ok ? card.card : []));
    return {
      ...rest,
      id,
      title: first!.title,
      further: further.flatMap(({ title, card }) =>
        card.ok || rest.open ? title : [],
      ),
      cards: usable ? cards : [],
      problem:
        rest.open || first!.card.ok
          ? undefined
          : metricProblemText(first!.card.problem, copy),
      cut:
        first!.card.ok && first!.card.cut
          ? cutText(first!.card.cut, copy)
          : undefined,
      chosen: usable && (said.chosen[id] ?? true),
      written: metrics[0]!,
    };
  };
  const suggested = suggestions.map((suggestion) => {
    const { id, metrics, questions, repeated } = suggestion;
    const written = said.written[id];
    const followed = metrics.some(({ groups }) => groups[0]?.kind === "time");
    if (written)
      return rowOf(
        id,
        [
          written,
          ...(followed &&
          written.metric.operation !== "latest" &&
          !written.metric.groups.some(({ kind }) => kind === "time")
            ? [{ ...written, metric: daily(written.metric) }]
            : []),
        ],
        { open: false, own: false, repeated },
      );
    return rowOf(
      id,
      metrics.map((metric) => ({ metric, typed: [] })),
      {
        open: questions.some((question) => !isAnswered(question, said.answers)),
        own: false,
        repeated,
      },
    );
  });
  const added = read
    ? Object.entries(said.written)
        .filter(([id]) => !suggestions.some((entry) => entry.id === id))
        .map(([id, written]) =>
          rowOf(id, [written], { open: false, own: true }),
        )
    : [];
  const rows = [...suggested, ...added];
  return {
    eventKey,
    rows,
    questions: questionsOf(suggestions.filter(({ id }) => !said.written[id])),
    answers: said.answers,
    cards: rows.flatMap(({ chosen, cards }) => (chosen ? cards : [])),
    answer: (id, values) =>
      say((said) => ({ ...said, answers: { ...said.answers, [id]: values } })),
    choose: (id, chosen) =>
      say((said) => ({ ...said, chosen: { ...said.chosen, [id]: chosen } })),
    write: (id, written) =>
      say((said) => ({
        ...said,
        written: { ...said.written, [id]: written },
        chosen: { ...said.chosen, [id]: true },
      })),
    remove: (id) =>
      say((said) => {
        const { [id]: _removed, ...written } = said.written;
        return { ...said, written };
      }),
  };
}

function Ask({
  question,
  chosen,
  onAnswer,
  messages,
}: {
  question: Question;
  chosen: readonly string[];
  onAnswer: (values: readonly string[]) => void;
  messages: AppMessages;
}) {
  const copy = messages.customAnalyses.metric;
  const values: Record<string, string | number> = {
    field: fieldName(question.path),
    ...("count" in question ? { count: question.count } : {}),
    ...("total" in question ? { total: question.total } : {}),
    ...("value" in question ? { value: question.value } : {}),
    ...("example" in question ? { example: question.example } : {}),
  };
  const text = formatI18nTemplate(copy.ask[question.kind], values);
  const answers: readonly (readonly [string, string])[] =
    question.kind === "tests"
      ? [
          ["include", copy.answers.include],
          ["exclude", copy.answers.exclude],
        ]
      : question.kind === "minor"
        ? [
            ["minor", copy.answers.minor],
            ["major", copy.answers.major],
          ]
        : question.kind === "duration"
          ? (["ms", "s", "min"] as const).map((id) => [id, copy.recordedAs[id]])
          : question.kind === "unit"
            ? [
                [ONE_UNIT, copy.answers.one],
                ...question.fields.map(
                  (path) =>
                    [
                      path,
                      formatI18nTemplate(copy.answers.unitBy, {
                        field: fieldName(path),
                      }),
                    ] as const,
                ),
              ]
            : [
                ["all", formatI18nTemplate(copy.answers.all, values)],
                ["answered", formatI18nTemplate(copy.answers.answered, values)],
              ];
  let options: ReactNode;
  if (question.kind === "success")
    options = question.values.map(({ value, events }) => (
      <Label key={value} className="flex gap-2">
        <Checkbox
          checked={chosen.includes(value)}
          onCheckedChange={(checked) =>
            onAnswer(
              checked
                ? [...chosen, value]
                : chosen.filter((item) => item !== value),
            )
          }
        />
        <span className="font-mono">{value}</span>
        <span className="text-xs text-muted-foreground tabular-nums">
          {events}
        </span>
      </Label>
    ));
  else
    options = (
      <RadioGroup
        className="flex flex-wrap gap-x-5 gap-y-2"
        aria-label={text}
        value={chosen[0] ?? ""}
        onValueChange={(value) => onAnswer([value])}
      >
        {answers.map(([id, label]) => (
          <Label key={id} className="flex gap-2">
            <RadioGroupItem value={id} />
            {label}
          </Label>
        ))}
      </RadioGroup>
    );
  return (
    <fieldset
      data-open={!chosen.length || undefined}
      className="space-y-2 border p-3 data-open:bg-primary/10"
    >
      <legend className="contents">
        <span className="text-sm">{text}</span>
      </legend>
      <div className="flex flex-wrap gap-x-5 gap-y-2">{options}</div>
    </fieldset>
  );
}

export function MetricPlanSection({
  plan,
  siteId,
  viewer,
  selection,
  locale,
  messages,
}: {
  readonly plan: MetricPlan;
  readonly siteId: string;
  readonly viewer: string;
  readonly selection: CanvasCardSelection;
  readonly locale: Locale;
  readonly messages: AppMessages;
}) {
  const copy = messages.customAnalyses.metric;
  const [editing, setEditing] = useState<{
    readonly id: string;
    /** Counts the openings: what was left without saving does not come back. */
    readonly turn: number;
    readonly initial?: WrittenMetric;
  } | null>(null);
  // Stays mounted with what it last showed while it closes.
  const [open, setOpen] = useState(false);
  const edit = (id: string, initial?: WrittenMetric) => {
    setEditing((last) => ({ id, initial, turn: (last?.turn ?? 0) + 1 }));
    setOpen(true);
  };
  return (
    <div className="space-y-6">
      {plan.questions.length > 0 && (
        <section className="space-y-3" aria-label={copy.questions}>
          <div className="space-y-1">
            <h2 className="text-sm font-medium">{copy.questions}</h2>
            <p className="text-xs text-muted-foreground">
              {copy.questionsHint}
            </p>
          </div>
          {plan.questions.map((question) => (
            <Ask
              key={question.id}
              question={question}
              chosen={answerOf(question, plan.answers)}
              messages={messages}
              onAnswer={(values) => plan.answer(question.id, values)}
            />
          ))}
        </section>
      )}
      <section className="space-y-3" aria-label={copy.suggested}>
        <div className="space-y-1">
          <h2 className="text-sm font-medium">{copy.suggested}</h2>
          <p className="text-xs text-muted-foreground">{copy.suggestedHint}</p>
        </div>
        <ul className="divide-y border">
          {plan.rows.map((row) => (
            <li key={row.id} className="flex items-start gap-2 p-3">
              <Label className="flex min-w-0 flex-1 items-start gap-3 font-normal">
                <Checkbox
                  className="mt-0.5"
                  aria-label={row.title}
                  checked={row.chosen}
                  disabled={row.open || Boolean(row.problem)}
                  onCheckedChange={(checked) =>
                    plan.choose(row.id, checked === true)
                  }
                />
                <span className="min-w-0 flex-1 space-y-1">
                  <span className="block text-sm wrap-break-word">
                    {row.title}
                  </span>
                  {row.further.map((title) => (
                    <span
                      key={title}
                      className="block text-xs wrap-break-word text-muted-foreground"
                    >
                      {title}
                    </span>
                  ))}
                  {row.repeated && (
                    <span className="block text-xs text-muted-foreground">
                      {formatI18nTemplate(copy.repeated, {
                        ...row.repeated,
                        field: fieldName(row.repeated.path),
                      })}
                    </span>
                  )}
                  {row.cut && (
                    <span className="block text-xs text-muted-foreground">
                      {row.cut}
                    </span>
                  )}
                  {(row.open || row.problem) && (
                    <span
                      className={
                        "block text-xs " +
                        (row.open ? "text-primary" : "text-destructive")
                      }
                    >
                      {row.open ? copy.open : row.problem}
                    </span>
                  )}
                </span>
              </Label>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={formatI18nTemplate(copy.edit, { title: row.title })}
                onClick={() => edit(row.id, row.written)}
              >
                <RiEditLine />
              </Button>
              {row.own && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={formatI18nTemplate(copy.remove, {
                    title: row.title,
                  })}
                  onClick={() => plan.remove(row.id)}
                >
                  <RiCloseLine />
                </Button>
              )}
            </li>
          ))}
        </ul>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => edit(newEditorId("own_"))}
        >
          <RiAddLine data-icon="inline-start" />
          {copy.add}
        </Button>
      </section>
      {editing && (
        <MetricDialog
          key={editing.turn}
          open={open}
          onOpenChange={setOpen}
          viewer={viewer}
          siteId={siteId}
          event={plan.eventKey}
          initial={editing.initial}
          selection={selection}
          locale={locale}
          messages={messages}
          onAdd={(written) => plan.write(editing.id, written)}
        />
      )}
    </div>
  );
}
