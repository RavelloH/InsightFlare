import { useMemo, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Label } from "@insightflare/ui/label";
import { PageHeading } from "@insightflare/ui/page-heading";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Spinner } from "@insightflare/ui/spinner";
import { RiAddLine, RiCheckLine } from "@remixicon/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import {
  createCanvasDashboard,
  dashboardKeys,
} from "@/lib/custom-dashboards/client/api";
import { dashboardConfigSchema } from "@/lib/custom-dashboards/contract/config";
import { migrateDashboardConfigV1 } from "@/lib/custom-dashboards/contract/config-v2";
import { BASE_LAYOUT_COLUMNS } from "@/lib/custom-dashboards/contract/sizes";
import {
  DASHBOARD_TEMPLATES,
  instantiateTemplate,
  templateSourceKind,
} from "@/lib/custom-dashboards/templates";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { navigateWithTransition } from "@/lib/page-transition";
import { useRouter } from "@/lib/router";
import { cn } from "@/lib/utils";

import type { DashboardPageLinks } from "./dashboard-page";
import {
  DashboardSettingsFields,
  type DashboardSettingsForm,
} from "./settings-fields";
import { type CatalogTeam, useSourceCatalog } from "./source-catalog";
import { TemplateThumbnail } from "./template-thumbnail";

export function NewDashboardPage({
  userId,
  teamId,
  teams,
  messages,
  links,
}: {
  readonly userId: string;
  /** null creates a personal dashboard. */
  readonly teamId: string | null;
  readonly teams: readonly CatalogTeam[];
  readonly messages: AppMessages;
  readonly links: DashboardPageLinks;
}) {
  const copy = messages.customDashboards;
  const router = useRouter();
  const queryClient = useQueryClient();
  const catalogTeams = useMemo(
    () => (teamId ? teams.filter((team) => team.id === teamId) : teams),
    [teamId, teams],
  );
  const catalog = useSourceCatalog(userId, catalogTeams);
  const [templateId, setTemplateId] = useState("traffic-overview");
  const template =
    DASHBOARD_TEMPLATES.find((item) => item.id === templateId) ??
    DASHBOARD_TEMPLATES[0];
  const [settings, setSettings] = useState<DashboardSettingsForm>({
    name: "",
    description: "",
    visibility: "private",
  });
  const [sources, setSources] = useState<Record<string, string>>({});
  // A single readable site or team is filled in automatically and shown,
  // never guessed among several.
  const onlySite =
    catalog.sites.length === 1 ? catalog.sites[0]?.id : undefined;
  const onlyTeam =
    catalog.teams.length === 1 ? catalog.teams[0]?.id : undefined;
  const sourceFor = (slot: string) =>
    sources[slot] ??
    (templateSourceKind(slot) === "team" ? onlyTeam : onlySite) ??
    "";
  const templateName = (id: string) =>
    (copy.templates as Record<string, string>)[id] ?? id;

  const config = useMemo(() => {
    if (!template) return null;
    if (template.id === "blank")
      return dashboardConfigSchema.parse({
        defaults: { comparison: { mode: "previous" } },
        cards: [],
        layout: { baseColumns: BASE_LAYOUT_COLUMNS, items: [] },
      });
    return instantiateTemplate(
      template,
      Object.fromEntries(
        template.sourceSlots.map((slot) => {
          const id =
            sources[slot] ??
            (templateSourceKind(slot) === "team" ? onlyTeam : onlySite);
          if (!id) return [slot, undefined];
          return [
            slot,
            templateSourceKind(slot) === "team"
              ? { type: "team" as const, teamId: id }
              : { type: "site" as const, siteId: id },
          ];
        }),
      ),
      copy.templateCardTitles as Record<string, string>,
    );
  }, [copy.templateCardTitles, onlySite, onlyTeam, sources, template]);

  const create = useMutation({
    mutationFn: () => {
      if (!config) throw new Error("template sources are incomplete");
      return createCanvasDashboard({
        teamId,
        name:
          settings.name.trim() ||
          (template && template.id !== "blank"
            ? templateName(template.id)
            : copy.create.defaultName),
        description: settings.description,
        visibility: teamId ? settings.visibility : "private",
        config: migrateDashboardConfigV1(config),
      });
    },
    onSuccess: ({ dashboard }) => {
      queryClient.setQueryData(
        dashboardKeys.canvasDetail(userId, dashboard.id),
        {
          dashboard,
        },
      );
      void queryClient.invalidateQueries({
        queryKey: [...dashboardKeys.all(userId), "list"],
      });
      toast.success(copy.toasts.created);
      navigateWithTransition(router, `${links.dashboard(dashboard.id)}?edit=1`);
    },
    onError: () => toast.error(copy.toasts.saveFailed),
  });

  return (
    <div className="space-y-6">
      <PageHeading title={copy.create.title} subtitle={copy.create.subtitle} />
      <section className="space-y-3">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="text-sm font-medium">{copy.create.templates}</h2>
          <span className="text-xs text-muted-foreground">
            {formatI18nTemplate(copy.create.templateCount, {
              count: DASHBOARD_TEMPLATES.length,
            })}
          </span>
        </div>
        <div
          role="radiogroup"
          aria-label={copy.create.templates}
          className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3"
        >
          {DASHBOARD_TEMPLATES.map((item) => (
            <button
              key={item.id}
              type="button"
              role="radio"
              aria-checked={item.id === templateId}
              onClick={() => setTemplateId(item.id)}
              className={cn(
                "group flex flex-col border bg-card text-left transition-colors focus-visible:outline-1 focus-visible:outline-ring",
                item.id === templateId
                  ? "border-primary ring-1 ring-primary"
                  : "border-border hover:border-foreground/30",
              )}
            >
              <div className="border-b border-border bg-muted/40 p-3">
                {item.cards.length ? (
                  <TemplateThumbnail template={item} />
                ) : (
                  <div className="flex h-28 items-center justify-center border border-dashed border-border text-muted-foreground">
                    <RiAddLine className="size-5" aria-hidden />
                  </div>
                )}
              </div>
              <div className="flex items-start gap-2 p-3">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium">{templateName(item.id)}</p>
                  <p className="line-clamp-2 text-xs text-muted-foreground">
                    {
                      (copy.templateDescriptions as Record<string, string>)[
                        item.id
                      ]
                    }
                  </p>
                </div>
                <span
                  aria-hidden
                  className={cn(
                    "mt-0.5 inline-flex size-4 shrink-0 items-center justify-center border",
                    item.id === templateId
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border",
                  )}
                >
                  {item.id === templateId ? (
                    <RiCheckLine className="size-3" />
                  ) : null}
                </span>
              </div>
            </button>
          ))}
        </div>
      </section>

      <section className="border border-border bg-card">
        <div className="border-b border-border px-4 py-3">
          <h2 className="text-sm font-medium">{copy.create.details}</h2>
        </div>
        <div className="grid gap-6 p-4 md:grid-cols-2">
          <DashboardSettingsFields
            form={settings}
            onChange={setSettings}
            canShare={teamId !== null}
            messages={messages}
          />
          {/* Templates differ in how many sources they need; the section
              resizes instead of jumping. */}
          <AutoResizer initial={false} duration={0.2}>
            <AutoTransition
              transitionKey={template?.sourceSlots.join(",") ?? ""}
              type="fade"
              duration={0.18}
              initial={false}
            >
              {template && template.sourceSlots.length > 0 ? (
                <div className="space-y-4">
                  <h3 className="text-sm font-medium">{copy.create.sources}</h3>
                  {template.sourceSlots.map((slot) => (
                    <div key={slot} className="space-y-1.5">
                      <Label>
                        {(copy.sourceSlots as Record<string, string>)[slot] ??
                          slot}
                      </Label>
                      <Select
                        value={sourceFor(slot) || undefined}
                        onValueChange={(id) =>
                          setSources((current) => ({ ...current, [slot]: id }))
                        }
                      >
                        <SelectTrigger className="w-full">
                          <SelectValue
                            placeholder={copy.editor.sourcePlaceholder}
                          />
                        </SelectTrigger>
                        <SelectContent>
                          {templateSourceKind(slot) === "team"
                            ? catalog.teams.map((team) => (
                                <SelectItem key={team.id} value={team.id}>
                                  {team.name}
                                </SelectItem>
                              ))
                            : null}
                          {templateSourceKind(slot) === "team"
                            ? null
                            : catalog.teams.map((team) => {
                                const sites = catalog.sites.filter(
                                  (site) => site.teamId === team.id,
                                );
                                if (sites.length === 0) return null;
                                return (
                                  <SelectGroup key={team.id}>
                                    {catalog.teams.length > 1 ? (
                                      <SelectLabel>{team.name}</SelectLabel>
                                    ) : null}
                                    {sites.map((site) => (
                                      <SelectItem key={site.id} value={site.id}>
                                        {site.name}
                                      </SelectItem>
                                    ))}
                                  </SelectGroup>
                                );
                              })}
                        </SelectContent>
                      </Select>
                    </div>
                  ))}
                </div>
              ) : (
                <span />
              )}
            </AutoTransition>
          </AutoResizer>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-3 border-t border-border px-4 py-3">
          <AutoTransition
            as="span"
            transitionKey={config ? "ready" : "missing"}
            type="fade"
            duration={0.18}
            initial={false}
            className="mr-auto text-xs text-muted-foreground"
          >
            {config ? null : copy.create.sourcesRequired}
          </AutoTransition>
          <Button
            type="button"
            disabled={!config || create.isPending}
            onClick={() => create.mutate()}
          >
            {create.isPending ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <RiAddLine data-icon="inline-start" />
            )}
            {create.isPending ? copy.create.creating : copy.create.create}
          </Button>
        </div>
      </section>
    </div>
  );
}
