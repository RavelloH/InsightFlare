import type { ReactNode } from "react";
import { Badge } from "@insightflare/ui/badge";
import { Button } from "@insightflare/ui/button";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerScrollArea,
  DrawerTitle,
} from "@insightflare/ui/drawer";

import { numberFormat } from "@/lib/dashboard/format";
import type {
  SmartIndexDiagnostics,
  SmartIndexSample,
} from "@/lib/edge/events/smart-index-diagnostics";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

type Candidate = SmartIndexDiagnostics["candidates"][number];
type Messages = AppMessages["managementPages"]["smartIndex"];

const STAGES = ["candidate", "evaluating", "effective"] as const;

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-3">
      <h3 className="text-sm font-medium">{title}</h3>
      {children}
    </section>
  );
}

export function SmartIndexDetail({
  locale,
  t,
  row,
  sample,
  busy,
  open,
  onOpenChange,
  onSample,
  onToggleSite,
}: {
  locale: Locale;
  t: Messages;
  row: Candidate | undefined;
  sample: SmartIndexSample | undefined;
  busy: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSample: (row: Candidate) => void;
  onToggleSite: (row: Candidate) => void;
}) {
  return (
    <Drawer open={open} onOpenChange={onOpenChange} direction="right">
      <DrawerContent
        data-dashboard-floating-layer="smart-index-drawer"
        className="!w-full !max-w-none sm:!w-[min(58vw,34rem)]"
        overlayClassName="hidden"
      >
        <DrawerHeader className="border-b">
          <DrawerTitle>{t.detailTitle}</DrawerTitle>
          <DrawerDescription className="break-all">
            {row ? `${row.siteName} · ${row.eventName} · ${row.path}` : null}
          </DrawerDescription>
        </DrawerHeader>
        <DrawerScrollArea contentClassName="p-4">
          {row ? (
            <Detail
              locale={locale}
              t={t}
              row={row}
              sample={sample}
              busy={busy}
              onSample={onSample}
              onToggleSite={onToggleSite}
            />
          ) : null}
        </DrawerScrollArea>
      </DrawerContent>
    </Drawer>
  );
}

function Detail({
  locale,
  t,
  row,
  sample,
  busy,
  onSample,
  onToggleSite,
}: {
  locale: Locale;
  t: Messages;
  row: Candidate;
  sample: SmartIndexSample | undefined;
  busy: boolean;
  onSample: (row: Candidate) => void;
  onToggleSite: (row: Candidate) => void;
}) {
  const now = Date.now();
  const count = (value: number) => numberFormat(locale, value);
  const time = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  const day = new Intl.DateTimeFormat(locale, {
    month: "numeric",
    day: "numeric",
    timeZone: "UTC",
  });
  const stage = STAGES.findIndex((value) => value === row.status);
  const peak = Math.max(1, ...row.daily.map((entry) => entry.statements));
  const metrics = [
    [t.requests, row.recent.requests],
    [t.statements, row.recent.statements],
    [t.measured, row.recent.costedStatements],
    [t.rowsRead, row.recent.rowsRead],
    [t.rewritten, row.recent.rewrittenStatements],
    [t.activeDays, row.recent.activeDays],
    [t.savedEstimate, row.estimatedNetSavedRows],
    [t.planUses, row.verifiedPlanUses],
    [t.buildWrites, row.measuredBuildWrites],
  ] as const;
  const events = (
    [
      [t.firstObserved, row.firstObservedAt],
      [t.indexCreated, row.indexCreatedAt],
      [t.evaluated, row.lastEvaluatedAt],
      [t.dropped, row.indexDroppedAt],
      [t.lastObserved, row.lastObservedAt],
      // Deadlines only matter while they are still ahead.
      [
        t.cooldownEnds,
        row.cooldownUntil !== null && row.cooldownUntil > now
          ? row.cooldownUntil
          : null,
      ],
    ] as const
  )
    .flatMap(([label, at]) => (at === null ? [] : [{ label, at }]))
    .sort((a, b) => a.at - b.at);

  return (
    <div className="space-y-5 text-sm">
      <div className="flex flex-wrap gap-2">
        <Badge variant="secondary">{t.logical[row.status]}</Badge>
        <Badge variant="outline">{t.physical[row.physicalStatus]}</Badge>
        <Badge variant="outline">
          {t.policy}: {t.policies[row.policy]}
        </Badge>
        <Badge variant="outline">
          {row.valueType === 1 ? t.typeText : t.typeNumber}
        </Badge>
        {row.systemEvent ? (
          <Badge variant="outline">{t.systemEvent}</Badge>
        ) : null}
      </div>

      {stage >= 0 ? (
        <ol className="grid grid-cols-3 gap-1">
          {STAGES.map((value, index) => (
            <li
              key={value}
              aria-current={index === stage ? "step" : undefined}
              className={`border-t-2 pt-1 text-xs ${
                index <= stage
                  ? "border-primary"
                  : "border-muted text-muted-foreground"
              }`}
            >
              {t.logical[value]}
            </li>
          ))}
        </ol>
      ) : null}

      <Section title={t.conclusion}>
        <p>
          {row.status === "effective" && row.verifiedPlanUses > 0
            ? formatI18nTemplate(t.evidence, {
                plans: count(row.verifiedPlanUses),
                writes: count(row.measuredBuildWrites),
                saved: count(row.estimatedNetSavedRows),
              })
            : t.recommendations[row.recommendation]}
        </p>
        {sample ? (
          <p role="status">
            {formatI18nTemplate(t.sampleResult, {
              events: count(sample.sampledEvents),
              values: count(sample.sampledTypedValues),
              distinct: count(sample.distinctValues),
              largest: count(sample.largestValueGroup),
            })}
          </p>
        ) : null}
        {row.siteAutomatic ? null : (
          <p className="text-muted-foreground">{t.sitePaused}</p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={
              busy ||
              row.policy === "disabled" ||
              row.recommendation === "unsupported"
            }
            onClick={() => onSample(row)}
          >
            {t.sample}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => onToggleSite(row)}
          >
            {row.siteAutomatic ? t.pauseSite : t.resumeSite}
          </Button>
        </div>
      </Section>

      <Section title={t.workloadTitle}>
        <dl className="grid gap-3 sm:grid-cols-2">
          {metrics.map(([label, value]) => (
            <div key={label} className="space-y-1">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="font-mono text-xs">{count(value)}</dd>
            </div>
          ))}
        </dl>
      </Section>

      <Section title={t.activity}>
        <div className="flex h-20 items-end gap-1">
          {row.daily.map((entry) => (
            <div
              key={entry.day}
              className="relative flex-1 bg-muted-foreground/25"
              style={{ height: `${(entry.statements / peak) * 100}%` }}
              title={`${day.format(entry.day)} · ${count(entry.statements)}`}
            >
              <div
                className="absolute inset-x-0 bottom-0 bg-primary"
                style={{
                  height: `${
                    Math.min(
                      1,
                      entry.rewritten / Math.max(1, entry.statements),
                    ) * 100
                  }%`,
                }}
              />
            </div>
          ))}
        </div>
        <div className="flex justify-between text-xs text-muted-foreground">
          <span>{day.format(row.daily[0]!.day)}</span>
          <span>{t.activityLegend}</span>
          <span>{day.format(row.daily.at(-1)!.day)}</span>
        </div>
      </Section>

      <Section title={t.timeline}>
        {events.length === 0 ? (
          <p className="text-muted-foreground">{t.noTimeline}</p>
        ) : (
          <ol className="border-l">
            {events.map((event) => (
              <li key={event.label} className="relative pb-3 pl-4 last:pb-0">
                <span
                  className={`absolute top-1.5 -left-1 size-2 ${
                    event.at > now ? "border bg-background" : "bg-primary"
                  }`}
                />
                <p>
                  {event.label}
                  {event.at > now ? (
                    <span className="ml-2 text-xs text-muted-foreground">
                      {t.upcoming}
                    </span>
                  ) : null}
                </p>
                <time
                  dateTime={new Date(event.at).toISOString()}
                  className="text-xs text-muted-foreground"
                >
                  {time.format(event.at)}
                </time>
              </li>
            ))}
          </ol>
        )}
      </Section>
    </div>
  );
}
