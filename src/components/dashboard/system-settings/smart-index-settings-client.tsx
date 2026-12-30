import { useState } from "react";
import { Button } from "@insightflare/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Spinner } from "@insightflare/ui/spinner";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";

import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type {
  PayloadIndexPolicy,
  SmartIndexDiagnostics,
  SmartIndexSample,
} from "@/lib/edge/events/smart-index-diagnostics";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

type Candidate = SmartIndexDiagnostics["candidates"][number];
const POLICIES: readonly PayloadIndexPolicy[] = ["auto", "pinned", "disabled"];

export function SmartIndexSettingsClient({
  locale,
  messages,
  userId,
}: {
  locale: Locale;
  messages: AppMessages;
  userId: string;
}) {
  const t = messages.systemSettings.smartIndex;
  const [expanded, setExpanded] = useState(false);
  const [afterId, setAfterId] = useState(0);
  const [busy, setBusy] = useState<number | null>(null);
  const [samples, setSamples] = useState<Record<string, SmartIndexSample>>({});
  const diagnostics = useQuery({
    queryKey: ["dashboard", "smart-index", userId, afterId],
    enabled: expanded,
    queryFn: ({ signal }) =>
      requestAdminService<SmartIndexDiagnostics>("smart-index", {
        params: { afterId },
        signal,
      }),
  });

  async function updateSite(siteId: string, automatic: boolean) {
    // No candidate has id 0: every control is held while the site changes.
    setBusy(0);
    try {
      await requestAdminService("smart-index", {
        method: "PATCH",
        body: { siteId, automatic },
      });
    } catch {
      toast.error(t.updateFailed);
    } finally {
      await diagnostics.refetch();
      setBusy(null);
    }
  }

  const sampleKey = (row: Candidate) => [row.id, row.firstObservedAt].join(".");
  async function update(row: Candidate, policy?: PayloadIndexPolicy) {
    setBusy(row.id);
    const version = {
      id: row.id,
      revision: row.revision,
      firstObservedAt: row.firstObservedAt,
    };
    try {
      if (policy) {
        await requestAdminService("smart-index", {
          method: "PATCH",
          body: { ...version, policy },
        });
      } else {
        const sample = await requestAdminService<SmartIndexSample>(
          "smart-index",
          { method: "POST", body: version },
        );
        setSamples((previous) => ({ ...previous, [sampleKey(row)]: sample }));
      }
    } catch {
      toast.error(t.updateFailed);
    } finally {
      await diagnostics.refetch();
      setBusy(null);
    }
  }

  const number = new Intl.NumberFormat(locale);
  const time = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  const data = diagnostics.data;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t.title}</CardTitle>
        <CardDescription>{t.description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <Button
          variant="outline"
          size="sm"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? t.hide : t.show}
        </Button>
        {expanded && diagnostics.isPending ? <Spinner /> : null}
        {expanded && diagnostics.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {t.loadFailed}
          </p>
        ) : null}
        {expanded && data ? (
          <>
            <p className="text-xs text-muted-foreground">
              {data.mode === "managed" ? t.managed : t.paused}
            </p>
            <p className="text-xs text-muted-foreground">
              {formatI18nTemplate(t.limits, {
                days: data.limits.observationDays,
                database: data.limits.candidatesPerDatabase,
                site: data.limits.candidatesPerSite,
              })}
            </p>
            {!data.candidates.length ? (
              <p className="text-sm text-muted-foreground">{t.empty}</p>
            ) : null}
            <ul className="divide-y divide-border">
              {data.candidates.map((row) => {
                const sample = samples[sampleKey(row)];
                const inCooldown =
                  row.nextSampleAt !== null && row.nextSampleAt > Date.now();
                return (
                  <li key={sampleKey(row)} className="space-y-2 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0 break-words">
                        <span className="text-sm font-medium">
                          {row.eventName}
                        </span>
                        {row.systemEvent ? (
                          <span className="ml-2 text-xs text-muted-foreground">
                            {t.systemEvent}
                          </span>
                        ) : null}
                        <code className="ml-2 text-xs">{row.path}</code>
                        <span className="ml-2 text-xs text-muted-foreground">
                          {row.siteId}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Select
                          value={row.policy}
                          disabled={busy !== null}
                          onValueChange={(policy) => {
                            if (POLICIES.includes(policy as PayloadIndexPolicy))
                              void update(row, policy as PayloadIndexPolicy);
                          }}
                        >
                          <SelectTrigger
                            aria-label={t.policy}
                            className="min-w-28"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {POLICIES.map((policy) => (
                              <SelectItem key={policy} value={policy}>
                                {t.policies[policy]}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={
                            busy !== null ||
                            inCooldown ||
                            row.policy === "disabled" ||
                            row.recommendation === "unsupported"
                          }
                          onClick={() => void update(row)}
                        >
                          {t.sample}
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy !== null}
                          onClick={() =>
                            void updateSite(row.siteId, !row.siteAutomatic)
                          }
                        >
                          {row.siteAutomatic ? t.pauseSite : t.resumeSite}
                        </Button>
                      </div>
                    </div>
                    {row.siteAutomatic ? null : (
                      <p className="text-xs text-muted-foreground">
                        {t.sitePaused}
                      </p>
                    )}
                    <p className="text-xs text-muted-foreground">
                      {formatI18nTemplate(t.state, {
                        logical: t.logical[row.status],
                        physical: t.physical[row.physicalStatus],
                      })}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {formatI18nTemplate(t.workload, {
                        requests: number.format(row.recent.requests),
                        statements: number.format(row.recent.statements),
                        measured: number.format(row.recent.costedStatements),
                        reads: number.format(row.recent.rowsRead),
                        rewritten: number.format(
                          row.recent.rewrittenStatements,
                        ),
                      })}
                    </p>
                    {row.status === "effective" && row.verifiedPlanUses > 0 ? (
                      <p className="text-xs text-muted-foreground">
                        {formatI18nTemplate(t.evidence, {
                          plans: number.format(row.verifiedPlanUses),
                          writes: number.format(row.measuredBuildWrites),
                          saved: number.format(row.estimatedNetSavedRows),
                        })}
                      </p>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        {t.recommendations[row.recommendation]}
                      </p>
                    )}
                    {inCooldown && row.nextSampleAt !== null ? (
                      <p className="text-xs text-muted-foreground">
                        {formatI18nTemplate(t.cooledUntil, {
                          date: time.format(row.nextSampleAt),
                        })}
                      </p>
                    ) : null}
                    {sample ? (
                      <p
                        role="status"
                        className="text-xs text-muted-foreground"
                      >
                        {formatI18nTemplate(t.sampleResult, {
                          events: number.format(sample.sampledEvents),
                          values: number.format(sample.sampledTypedValues),
                          distinct: number.format(sample.distinctValues),
                          largest: number.format(sample.largestValueGroup),
                        })}
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            {afterId > 0 || data.nextCursor !== null ? (
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={afterId === 0}
                  onClick={() => setAfterId(0)}
                >
                  {t.first}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={data.nextCursor === null}
                  onClick={() => {
                    if (data.nextCursor !== null) setAfterId(data.nextCursor);
                  }}
                >
                  {t.next}
                </Button>
              </div>
            ) : null}
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}
