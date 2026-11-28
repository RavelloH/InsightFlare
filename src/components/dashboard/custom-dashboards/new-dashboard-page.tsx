import { useMemo, useState } from "react";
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
import { RiAddLine } from "@remixicon/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import {
  createDashboard,
  dashboardKeys,
} from "@/lib/custom-dashboards/client/api";
import { dashboardConfigSchema } from "@/lib/custom-dashboards/contract/config";
import { BASE_LAYOUT_COLUMNS } from "@/lib/custom-dashboards/contract/sizes";
import { solveLayout } from "@/lib/custom-dashboards/layout/solver";
import {
  DASHBOARD_TEMPLATES,
  type DashboardTemplate,
  instantiateTemplate,
  templateSourceKind,
} from "@/lib/custom-dashboards/templates";
import type { AppMessages } from "@/lib/i18n/messages";
import { navigateWithTransition } from "@/lib/page-transition";
import { useRouter } from "@/lib/router";
import { cn } from "@/lib/utils";

import type { DashboardPageLinks } from "./dashboard-page";
import {
  DashboardSettingsFields,
  type DashboardSettingsForm,
} from "./settings-fields";
import { type CatalogTeam, useSourceCatalog } from "./source-catalog";

/** Static footprint preview: never queries data. */
function TemplatePreview({ template }: { template: DashboardTemplate }) {
  const solved = solveLayout(
    template.cards.map((card, index) => ({
      cardId: String(index),
      size: card.size,
    })),
    BASE_LAYOUT_COLUMNS,
  );
  const rows = Math.max(solved.rows, 2);
  return (
    <div
      className="grid h-24 w-full gap-1"
      style={{
        gridTemplateColumns: `repeat(${BASE_LAYOUT_COLUMNS}, minmax(0, 1fr))`,
        gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
      }}
      aria-hidden
    >
      {solved.placements.map((placement) => (
        <div
          key={placement.cardId}
          className="border border-border bg-muted/60"
          style={{
            gridColumn: `${placement.x + 1} / span ${placement.columns}`,
            gridRow: `${placement.y + 1} / span ${placement.rows}`,
          }}
        />
      ))}
    </div>
  );
}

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
      return createDashboard({
        teamId,
        name:
          settings.name.trim() ||
          (template && template.id !== "blank"
            ? templateName(template.id)
            : copy.create.defaultName),
        description: settings.description,
        visibility: teamId ? settings.visibility : "private",
        config,
      });
    },
    onSuccess: ({ dashboard }) => {
      queryClient.setQueryData(dashboardKeys.detail(userId, dashboard.id), {
        dashboard,
      });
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
      <div
        role="radiogroup"
        aria-label={copy.create.title}
        className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3"
      >
        {DASHBOARD_TEMPLATES.map((item) => (
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-checked={item.id === templateId}
            onClick={() => setTemplateId(item.id)}
            className={cn(
              "space-y-3 border p-3 text-left transition-colors",
              item.id === templateId
                ? "border-primary bg-primary/5"
                : "border-border hover:bg-muted/30",
            )}
          >
            {item.cards.length ? (
              <TemplatePreview template={item} />
            ) : (
              <div className="flex h-24 items-center justify-center border border-dashed border-border text-muted-foreground">
                <RiAddLine className="size-5" aria-hidden />
              </div>
            )}
            <div>
              <p className="text-sm font-medium">{templateName(item.id)}</p>
              <p className="text-xs text-muted-foreground">
                {(copy.templateDescriptions as Record<string, string>)[item.id]}
              </p>
            </div>
          </button>
        ))}
      </div>

      <div className="grid max-w-3xl gap-6 md:grid-cols-2">
        <DashboardSettingsFields
          form={settings}
          onChange={setSettings}
          canShare={teamId !== null}
          messages={messages}
        />
        {template && template.sourceSlots.length > 0 ? (
          <div className="space-y-4">
            <h3 className="text-sm font-medium">{copy.create.sources}</h3>
            {template.sourceSlots.map((slot) => (
              <div key={slot} className="space-y-1.5">
                <Label>
                  {(copy.sourceSlots as Record<string, string>)[slot] ?? slot}
                </Label>
                <Select
                  value={sourceFor(slot) || undefined}
                  onValueChange={(id) =>
                    setSources((current) => ({ ...current, [slot]: id }))
                  }
                >
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder={copy.editor.sourcePlaceholder} />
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
        ) : null}
      </div>

      <div className="flex gap-2">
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
    </div>
  );
}
