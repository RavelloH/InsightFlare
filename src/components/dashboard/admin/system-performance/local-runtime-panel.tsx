import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { useQuery } from "@tanstack/react-query";

import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type { Locale } from "@/lib/i18n/config";
import type {
  LocalRuntimePoint,
  LocalRuntimeResponse,
} from "@/lib/local-runtime";

import { PERFORMANCE_QUERY_ROOT } from "./data";
import { formatCount, formatMs, type PerformanceCopy, template } from "./model";
import { InlineNote, StatGrid } from "./parts";

/** Only numbers: a minute without one is a gap and no zero. */
function numbers(
  series: LocalRuntimePoint[],
  pick: (point: LocalRuntimePoint) => number | null,
): number[] {
  return series
    .map(pick)
    .filter((value): value is number => typeof value === "number");
}

const total = (...values: (number | null)[]) =>
  values.every((value) => value === null)
    ? null
    : values.reduce<number>((sum, value) => sum + (value ?? 0), 0);

/** The server behind a self-hosted installation: see docker/README.md. */
export function LocalRuntimePanel({
  locale,
  copy: messages,
  from,
  to,
}: {
  locale: Locale;
  copy: PerformanceCopy;
  from: number;
  to: number;
}) {
  const copy = messages.server;
  const { data, isError, isPending } = useQuery({
    queryKey: [...PERFORMANCE_QUERY_ROOT, "runtime", from, to],
    queryFn: ({ signal }) =>
      requestAdminService<LocalRuntimeResponse>("system-performance", {
        params: { view: "runtime", from, to },
        signal,
      }),
    staleTime: 30_000,
    retry: false,
  });

  const series = data?.series ?? [];
  const status = data?.status ?? null;
  const last = (values: number[], format: (value: number) => string) =>
    values.length > 0 ? format(values.at(-1)!) : messages.emptyValue;
  const highest = (values: number[], format: (value: number) => string) =>
    values.length > 0 ? format(Math.max(...values)) : undefined;
  const highestNote = (...of: Parameters<typeof highest>) => {
    const value = highest(...of);
    return value && template(copy.highest, { value });
  };
  const bytes = (value: number) => {
    const large = value >= 2 ** 30;
    return new Intl.NumberFormat(locale, {
      style: "unit",
      unit: large ? "gigabyte" : "megabyte",
      maximumFractionDigits: large ? 2 : 0,
    }).format(value / (large ? 2 ** 30 : 2 ** 20));
  };
  const percent = (value: number) =>
    new Intl.NumberFormat(locale, {
      style: "percent",
      maximumFractionDigits: 0,
    }).format(value);
  const milliseconds = (value: number) => formatMs(locale, value);

  const cpu = numbers(series, (point) => {
    const used = total(
      point.workerdCpuMs,
      point.databaseCpuMs,
      point.observabilityCpuMs,
    );
    return used === null || !point.intervalMs
      ? null
      : used / point.intervalMs / (point.processors || 1);
  });
  const busiest = numbers(series, (point) => point.cpuShareMax);
  const memory = numbers(series, (point) => point.processesMemoryBytes);
  const database = numbers(series, (point) => point.mainDatabaseBytes);
  const free = numbers(series, (point) => point.volumeFreeBytes);
  const writes = numbers(series, (point) => point.writeWaitMaxMs);
  const reports = numbers(series, (point) => point.reportWaitMaxMs);
  const ended = series.reduce(
    (sum, point) =>
      sum +
      (point.writeTimedOut ?? 0) +
      (point.shortTimedOut ?? 0) +
      (point.reportTimedOut ?? 0) +
      (point.writeRefused ?? 0) +
      (point.shortRefused ?? 0) +
      (point.reportRefused ?? 0),
    0,
  );

  const notes: string[] = [];
  if (isError || (data && !status)) notes.push(copy.unavailable);
  if (status?.paused) notes.push(copy.paused);
  const dropped = status ? status.dropped.ordinary + status.dropped.errors : 0;
  if (dropped > 0)
    notes.push(template(copy.dropped, { count: formatCount(locale, dropped) }));
  if (status && status.damaged.length > 0)
    notes.push(
      template(copy.damaged, {
        days: [...new Set(status.damaged.map(({ day }) => day))].join(", "),
      }),
    );
  if (data && status && series.length === 0) notes.push(copy.noData);

  return (
    <Card>
      <CardHeader>
        <CardTitle>{copy.title}</CardTitle>
        <CardDescription>{copy.description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3" aria-busy={isPending}>
        <StatGrid
          items={[
            {
              id: "cpu",
              label: copy.cpu,
              value: last(cpu, percent),
              note: highestNote(busiest, percent),
            },
            {
              id: "memory",
              label: copy.memory,
              value: last(memory, bytes),
              note: highestNote(memory, bytes),
            },
            {
              id: "database",
              label: copy.database,
              value: last(database, bytes),
              note:
                free.length > 0
                  ? template(copy.free, { value: bytes(free.at(-1)!) })
                  : undefined,
            },
            {
              id: "write-wait",
              label: copy.writeWait,
              value: highest(writes, milliseconds) ?? messages.emptyValue,
            },
            {
              id: "report-wait",
              label: copy.reportWait,
              value: highest(reports, milliseconds) ?? messages.emptyValue,
              note: isError
                ? undefined
                : template(copy.ended, { count: formatCount(locale, ended) }),
            },
            {
              id: "store",
              label: copy.store,
              value: status
                ? `${bytes(status.bytes)} / ${bytes(status.limitBytes)}`
                : messages.emptyValue,
              note: status?.firstDay.invocations
                ? template(copy.since, { day: status.firstDay.invocations })
                : undefined,
            },
          ]}
        />
        {notes.map((note) => (
          <InlineNote key={note}>{note}</InlineNote>
        ))}
      </CardContent>
    </Card>
  );
}
