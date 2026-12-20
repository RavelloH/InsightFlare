import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { useQuery } from "@tanstack/react-query";

import {
  fetchEventTypeDetail,
  fetchEventTypeFields,
  fetchEventTypeFieldValues,
} from "@/lib/dashboard/client/data/events";
import { filterQueryKey } from "@/lib/dashboard/filter-query-key";
import {
  CLIPBOARD_EVENT_KEY,
  FORM_START_EVENT_KEY,
  FORM_SUBMIT_EVENT_KEY,
} from "@/lib/dashboard/observation-report-keys";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { EventFieldValueStat } from "@/lib/dashboard-api/client/edge";
import type { FilterDocument } from "@/lib/filter-contract";
import type { AppMessages } from "@/lib/i18n/messages";

interface Input {
  siteId: string;
  window: TimeWindow;
  filters: FilterDocument;
}
type ReportKind = "form" | "clipboard";
type Copy = AppMessages["events"]["observationReports"];
type Rows = EventFieldValueStat[];

function count(rows: Rows, value: string) {
  return rows.find((r) => r.value === value)?.events ?? 0;
}
export async function readObservationReport(
  kind: ReportKind,
  input: Input,
  signal?: AbortSignal,
) {
  const { siteId, window, filters } = input;
  const values = async (
    key: string,
    path: string,
    valueType: "number" | "string" = "string",
    limit = 10,
  ) => {
    const payload = await fetchEventTypeFieldValues(
      siteId,
      window,
      key,
      path,
      valueType,
      filters,
      { signal, limit, preserveErrors: true },
    );
    if (!payload.ok) throw Error("observation_report_values_unavailable");
    return payload.data.items;
  };
  const summary = async (key: string) => {
    const payload = await fetchEventTypeDetail(siteId, window, key, filters, {
      signal,
      preserveErrors: true,
    });
    if (!payload.ok) throw Error("observation_report_detail_unavailable");
    return payload.summary;
  };
  if (kind === "clipboard") {
    const [methods, outcomes, keys, types] = await Promise.all([
      values(CLIPBOARD_EVENT_KEY, "/method"),
      values(CLIPBOARD_EVENT_KEY, "/outcome"),
      values(CLIPBOARD_EVENT_KEY, "/elementKey"),
      values(CLIPBOARD_EVENT_KEY, "/contentType"),
    ]);
    const app = count(methods, "app");
    const confirmed = count(outcomes, "confirmed");
    return {
      kind,
      native: count(methods, "native"),
      app,
      confirmed,
      keys,
      types,
    } as const;
  }
  const [
    start,
    submit,
    methods,
    outcomes,
    startKeys,
    submitKeys,
    durations,
    fields,
  ] = await Promise.all([
    summary(FORM_START_EVENT_KEY),
    summary(FORM_SUBMIT_EVENT_KEY),
    values(FORM_SUBMIT_EVENT_KEY, "/method"),
    values(FORM_SUBMIT_EVENT_KEY, "/outcome"),
    values(FORM_START_EVENT_KEY, "/formKey"),
    values(FORM_SUBMIT_EVENT_KEY, "/formKey"),
    values(FORM_SUBMIT_EVENT_KEY, "/durationMs", "number"),
    fetchEventTypeFields(siteId, window, FORM_SUBMIT_EVENT_KEY, filters, {
      signal,
      preserveErrors: true,
      limit: 20,
    }),
  ]);
  if (!fields.ok) throw Error("observation_report_fields_unavailable");
  const attempts = count(outcomes, "attempt");
  const nativeAttempts = count(methods, "native");
  return {
    kind,
    start,
    submit,
    nativeAttempts,
    allAttempts: attempts,
    successes: count(outcomes, "success"),
    failures: count(outcomes, "failure"),
    startKeys,
    submitKeys,
    durations,
    durationSamples:
      fields.data.items.find(
        (f) => f.path === "/durationMs" && f.valueType === "number",
      )?.events ?? 0,
  } as const;
}

function Ranking({
  title,
  rows,
  empty,
  format,
  countLabel,
}: {
  title: string;
  rows: Rows;
  empty: string;
  format: (v: EventFieldValueStat["value"]) => string;
  countLabel: string;
}) {
  return (
    <div className="space-y-2">
      <h4 className="text-sm font-medium">{title}</h4>
      {rows.length ? (
        <ul className="space-y-1">
          {rows.map((row) => (
            <li
              key={String(row.value)}
              className="flex justify-between gap-3 text-sm"
            >
              <span className="break-all">{format(row.value)}</span>
              <span
                className="tabular-nums"
                aria-label={countLabel + ": " + row.events}
              >
                {row.events}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">{empty}</p>
      )}
    </div>
  );
}
export function ObservationReport({
  kind,
  labels,
  locale,
  ...input
}: Input & { kind: ReportKind; labels: Copy; locale: string }) {
  const query = useQuery({
    enabled: typeof globalThis.window !== "undefined",
    queryKey: [
      "observation-report",
      kind,
      input.siteId,
      input.window,
      filterQueryKey(input.filters),
    ],
    queryFn: ({ signal }) => readObservationReport(kind, input, signal),
  });
  const data = query.data;
  const number = new Intl.NumberFormat(locale);
  const unit = new Intl.NumberFormat(locale, {
    style: "unit",
    unit: "millisecond",
    unitDisplay: "short",
  });
  const metric = (title: string, value: number) => (
    <div key={title}>
      <dt className="text-muted-foreground">{title}</dt>
      <dd className="tabular-nums">{number.format(value)}</dd>
    </div>
  );
  const listed = (
    title: string,
    rows: Rows,
    format: (v: EventFieldValueStat["value"]) => string = String,
  ) => (
    <Ranking
      {...{ title, rows, format }}
      empty={labels.noCapturedValues}
      countLabel={labels.records}
    />
  );
  return (
    <Card aria-busy={query.isPending} data-observation-report={kind}>
      <CardHeader>
        <CardTitle>
          {kind === "form" ? labels.formTitle : labels.clipboardTitle}
        </CardTitle>
        <CardDescription>{labels.periodNote}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {query.isError ? (
          <p role="alert" className="text-sm text-muted-foreground">
            {labels.loadError}
          </p>
        ) : null}
        {!query.isError && data?.kind === "clipboard" ? (
          <>
            <dl className="grid grid-cols-2 gap-3 text-sm md:grid-cols-3">
              {metric(labels.nativeCopies, data.native)}
              {metric(labels.appCopies, data.app)}
              {metric(labels.confirmedCopies, data.confirmed)}
            </dl>
            <p className="text-sm text-muted-foreground">
              {labels.clipboardNote}
            </p>
            <div className="grid gap-4 md:grid-cols-2">
              {listed(labels.copyKeys, data.keys)}
              {listed(labels.copyTypes, data.types)}
            </div>
          </>
        ) : null}
        {!query.isError && data?.kind === "form" ? (
          <>
            <dl className="grid grid-cols-2 gap-3 text-sm md:grid-cols-3">
              {metric(labels.startRecords, data.start.events)}
              {metric(labels.startVisitors, data.start.visitors)}
              {metric(labels.submitVisitors, data.submit.visitors)}
              {metric(labels.nativeAttempts, data.nativeAttempts)}
              {metric(labels.allAttempts, data.allAttempts)}
              {metric(labels.successes, data.successes)}
              {metric(labels.failures, data.failures)}
              {metric(labels.durationSamples, data.durationSamples)}
            </dl>
            <p className="text-sm text-muted-foreground">{labels.formNote}</p>
            <p className="text-sm text-muted-foreground">
              {labels.funnelUnavailable}
            </p>
            <div className="grid gap-4 md:grid-cols-3">
              {listed(labels.formStartKeys, data.startKeys)}
              {listed(labels.formSubmitKeys, data.submitKeys)}
              {listed(labels.formDurations, data.durations, (v) =>
                typeof v === "number" ? unit.format(v) : String(v),
              )}
            </div>
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}
