import {
  createContext,
  type ReactNode,
  useContext,
  useMemo,
  useRef,
  useState,
} from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Clickable } from "@insightflare/ui/clickable";
import { Disclosure } from "@insightflare/ui/disclosure";
import { Input } from "@insightflare/ui/input";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@insightflare/ui/responsive-dialog";
import { Spinner } from "@insightflare/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";
import { RiArrowUpLine, RiSparkling2Line } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import type {
  AssistFailure,
  ChartExplainInput,
  ChartExplainResult,
  ChartExplainStatus,
} from "@/lib/ai/chart-explanation";
import { chartOf, chartQuestions } from "@/lib/ai/chart-questions";
import { MAX_QUESTION_LENGTH, type PlaceChart } from "@/lib/ai/conversations";
import { demoChartFindings } from "@/lib/ai/demo-findings";
import {
  fetchPrivateJson,
  fetchPrivateJsonMutate,
} from "@/lib/dashboard/client/request";
import { intlLocale, numberFormat } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

const PATH = "/api/private/ai/explain-chart";
const isDemo = import.meta.env.VITE_DEMO_MODE === "1";
const DEMO_DELAY_MS = 900;

interface ChartExplainer {
  siteId: string;
  locale: Locale;
  messages: AppMessages;
  /** False when only questions can be asked. */
  explains: boolean;
  /** Whether charts with `detailed` rows can be explained too. */
  explainsDetailed: boolean;
  ask: ((question: string, chart: PlaceChart) => void) | null;
}

const ChartExplainerContext = createContext<ChartExplainer | null>(null);

/** Mounted for signed-in site pages only, never for shared or embedded ones. */
export function ChartExplainerProvider({
  siteId,
  locale,
  messages,
  ask,
  children,
}: Pick<ChartExplainer, "siteId" | "locale" | "messages"> & {
  ask?: ChartExplainer["ask"];
  children: ReactNode;
}) {
  const status = useQuery({
    queryKey: ["dashboard", "ai-chart-status", siteId],
    queryFn: async ({ signal }) =>
      (
        await fetchPrivateJson<{ data: ChartExplainStatus }>(
          PATH,
          { siteId },
          { signal },
        )
      ).data,
    enabled: !isDemo && typeof window !== "undefined",
    staleTime: 5 * 60_000,
    retry: false,
  });
  const explains = isDemo || status.data?.available === true;
  const asks = isDemo || status.data?.conversations === true;
  const explainsDetailed = status.data?.detailed !== false;
  const value = useMemo(
    () =>
      explains || (asks && ask)
        ? {
            siteId,
            locale,
            messages,
            explains,
            explainsDetailed,
            ask: (asks && ask) || null,
          }
        : null,
    [explains, explainsDetailed, asks, ask, siteId, locale, messages],
  );
  return (
    <ChartExplainerContext.Provider value={value}>
      {children}
    </ChartExplainerContext.Provider>
  );
}

/** Null when charts cannot be explained here. */
export function useChartExplainer(): ChartExplainer | null {
  return useContext(ChartExplainerContext);
}

class ExplainError extends Error {
  constructor(readonly reason: AssistFailure) {
    super(reason);
  }
}

async function requestFindings(
  { siteId, messages }: ChartExplainer,
  input: ChartExplainInput,
): Promise<string[]> {
  if (isDemo) {
    await new Promise((resolve) => setTimeout(resolve, DEMO_DELAY_MS));
    return demoChartFindings(input, messages);
  }
  const { data } = await fetchPrivateJsonMutate<{ data: ChartExplainResult }>(
    PATH,
    "POST",
    { siteId },
    input,
  );
  if (data.status === "error") throw new ExplainError(data.reason);
  return data.findings;
}

function formatMoment(
  at: number,
  locale: Locale,
  timeZone: string,
  withTime = false,
): string {
  return new Intl.DateTimeFormat(intlLocale(locale), {
    dateStyle: "medium",
    ...(withTime ? { timeStyle: "short" as const } : {}),
    timeZone,
  }).format(at);
}

function DataTable({
  head,
  rows,
}: {
  head: readonly string[];
  rows: readonly (readonly string[])[];
}) {
  return (
    <div className="max-h-64 overflow-auto">
      <table className="w-full text-xs">
        <thead>
          <tr className="border-b text-muted-foreground">
            {head.map((label, index) => (
              <th
                key={index}
                className={
                  index === 0
                    ? "py-1.5 pr-3 text-start font-medium"
                    : "py-1.5 ps-3 text-end font-medium"
                }
              >
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((cells, rowIndex) => (
            <tr key={rowIndex} className="border-b last:border-b-0">
              {cells.map((cell, index) => (
                <td
                  key={index}
                  className={
                    index === 0
                      ? "break-all py-1.5 pr-3 text-start"
                      : "whitespace-nowrap py-1.5 ps-3 text-end tabular-nums"
                  }
                >
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The exact rows the explanation is based on. */
function SourceData({
  input,
  explainer: { locale, messages },
}: {
  input: ChartExplainInput;
  explainer: ChartExplainer;
}) {
  const t = messages.aiCharts;
  const { trend, rows, metrics, timeZone } = input;
  const withTime = trend?.interval === "hour" || trend?.interval === "minute";
  const rowTable =
    rows.length > 0 ? (
      <DataTable
        head={[
          input.dimension ?? "",
          ...metrics.flatMap((metric, index) =>
            rows.some((row) => row.values[index]?.previous !== undefined)
              ? [metric.label, t.previousPeriod]
              : [metric.label],
          ),
        ]}
        rows={rows.map((row) => [
          row.label,
          ...row.values.flatMap((cell, index) => {
            const value = cell.text ?? numberFormat(locale, cell.value);
            if (
              !rows.some((item) => item.values[index]?.previous !== undefined)
            )
              return [value];
            return [
              value,
              cell.previous === undefined
                ? "—"
                : (cell.previousText ?? numberFormat(locale, cell.previous)),
            ];
          }),
        ])}
      />
    ) : null;
  const trendTable = trend ? (
    <DataTable
      head={[t.time, ...trend.series.map((series) => series.label)]}
      rows={trend.points.map((point) => [
        formatMoment(point.at, locale, timeZone, withTime),
        ...point.values.map((value) => numberFormat(locale, value)),
      ])}
    />
  ) : null;
  return (
    <div className="grid gap-4">
      {rowTable}
      {trendTable}
    </div>
  );
}

/** Goes on in a conversation, which reads the data for itself. */
function AskForm({
  input,
  explainer: { messages },
  detailed,
  onAsk,
}: {
  input: ChartExplainInput;
  explainer: ChartExplainer;
  detailed: boolean;
  onAsk: (question: string) => void;
}) {
  const [text, setText] = useState("");
  const label = messages.aiCharts.ask;
  // The demo only knows the answers to its own questions.
  const questions = isDemo
    ? [messages.conversations.examples.compare]
    : chartQuestions(input, messages, detailed);
  return (
    <div className="grid gap-2">
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (text.trim()) onAsk(text);
        }}
      >
        <Input
          aria-label={label}
          placeholder={label}
          value={text}
          maxLength={MAX_QUESTION_LENGTH}
          onChange={(event) => setText(event.target.value)}
        />
        <Button
          type="submit"
          size="icon"
          aria-label={messages.conversations.send}
          title={messages.conversations.send}
          disabled={!text.trim()}
        >
          <RiArrowUpLine />
        </Button>
      </form>
      <div className="flex flex-wrap gap-2">
        {questions.map((question) => (
          <Button
            key={question}
            type="button"
            variant="outline"
            size="sm"
            className="h-auto min-h-7 max-w-full whitespace-normal text-start"
            onClick={() => onAsk(question)}
          >
            {question}
          </Button>
        ))}
      </div>
    </div>
  );
}

function ExplainDialogBody({
  input,
  explainer,
  detailed,
  onAsk,
}: {
  input: ChartExplainInput;
  explainer: ChartExplainer;
  detailed: boolean;
  onAsk: (question: string, chart: PlaceChart) => void;
}) {
  const { messages } = explainer;
  const t = messages.aiCharts;
  const query = useQuery({
    queryKey: ["dashboard", "ai-chart", explainer.siteId, input],
    queryFn: () => requestFindings(explainer, input),
    enabled: explainer.explains,
    // Every request costs quota: only reopening after a failure asks again.
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 30 * 60_000,
    retry: false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  const failure = query.error
    ? query.error instanceof ExplainError
      ? query.error.reason
      : "failed"
    : null;
  const canRetry =
    failure === "failed" || failure === "timeout" || failure === "unreliable";
  const state = query.data ? "ready" : query.isFetching ? "loading" : "error";
  return (
    <div className="grid gap-4">
      {explainer.explains ? (
        <AutoResizer initial={false}>
          <AutoTransition initial={false} transitionKey={state} duration={0.2}>
            {query.data ? (
              <ul className="grid gap-3 text-sm leading-relaxed">
                {query.data.map((finding, index) => (
                  <li
                    key={index}
                    className="border-s-2 border-foreground/20 ps-3"
                  >
                    {finding}
                  </li>
                ))}
              </ul>
            ) : state === "loading" ? (
              <div
                role="status"
                className="flex h-28 items-center justify-center gap-2 text-sm text-muted-foreground"
              >
                <Spinner />
                {t.loading}
              </div>
            ) : (
              <div
                role="alert"
                className="flex h-28 flex-col items-center justify-center gap-3 text-center text-sm text-muted-foreground"
              >
                {t.errors[failure ?? "failed"]}
                {canRetry ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void query.refetch()}
                  >
                    {t.retry}
                  </Button>
                ) : null}
              </div>
            )}
          </AutoTransition>
        </AutoResizer>
      ) : null}
      {explainer.ask ? (
        <AskForm
          input={input}
          explainer={explainer}
          detailed={detailed}
          onAsk={(question) =>
            onAsk(question, chartOf(input, detailed, query.data))
          }
        />
      ) : null}
      <div>
        <Disclosure title={t.sourceData}>
          <SourceData input={input} explainer={explainer} />
        </Disclosure>
        {explainer.explains ? (
          <p className="pt-3 text-xs text-muted-foreground">
            {isDemo ? t.demoNotice : t.notice}
          </p>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The small icon beside a card's own search and export icons. The data is
 * captured when the dialog opens, so live updates do not ask again.
 */
export function ExplainChartButton({
  getInput,
  detailed = false,
  disabled = false,
}: {
  getInput: () => ChartExplainInput | null | Promise<ChartExplainInput | null>;
  /** The chart names what conversations may only read when it is shared. */
  detailed?: boolean;
  disabled?: boolean;
}) {
  const context = useChartExplainer();
  const latestClick = useRef(0);
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState<ChartExplainInput | null>(null);
  if (!context) return null;
  // What is not shared is not sent to be explained, but can be asked about.
  const explainer =
    detailed && !context.explainsDetailed
      ? { ...context, explains: false }
      : context;
  if (!explainer.explains && !explainer.ask) return null;
  const { messages } = explainer;
  const t = messages.aiCharts;
  const action = explainer.explains ? t.action : t.ask;
  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Clickable
            className="size-6 text-muted-foreground hover:text-foreground"
            aria-label={action}
            disabled={disabled}
            onClick={async () => {
              const click = (latestClick.current += 1);
              const next = await getInput();
              if (!next || click !== latestClick.current) return;
              setInput(detailed ? { ...next, detailed } : next);
              setOpen(true);
            }}
          >
            <RiSparkling2Line className="size-4" />
          </Clickable>
        </TooltipTrigger>
        <TooltipContent>{action}</TooltipContent>
      </Tooltip>
      {input ? (
        <ResponsiveDialog open={open} onOpenChange={setOpen}>
          <ResponsiveDialogContent desktopClassName="max-w-lg">
            <ResponsiveDialogHeader>
              <ResponsiveDialogTitle icon={RiSparkling2Line}>
                {input.title}
              </ResponsiveDialogTitle>
              <ResponsiveDialogDescription>
                {`${formatMoment(input.period.from, explainer.locale, input.timeZone)} – ${formatMoment(input.period.to, explainer.locale, input.timeZone)}`}
              </ResponsiveDialogDescription>
            </ResponsiveDialogHeader>
            <ResponsiveDialogBody>
              <ExplainDialogBody
                input={input}
                explainer={explainer}
                detailed={detailed}
                onAsk={(question, chart) => {
                  setOpen(false);
                  explainer.ask?.(question, chart);
                }}
              />
            </ResponsiveDialogBody>
          </ResponsiveDialogContent>
        </ResponsiveDialog>
      ) : null}
    </>
  );
}
