import { useMemo, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { PageHeading } from "@insightflare/ui/page-heading";
import { Spinner } from "@insightflare/ui/spinner";
import { RiAddLine, RiCheckLine } from "@remixicon/react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import {
  createCanvasDashboard,
  dashboardKeys,
} from "@/lib/custom-dashboards/client/api";
import {
  DASHBOARD_PRESETS,
  type DashboardPresetIssue,
  type DashboardPresetSlot,
  type DashboardPresetSources,
  instantiateDashboardPreset,
} from "@/lib/custom-dashboards/presets/dashboards";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { navigateWithTransition } from "@/lib/page-transition";
import { useRouter } from "@/lib/router";
import { cn } from "@/lib/utils";

import { SourcePicker } from "./canvas-source-picker";
import type { DashboardPageLinks } from "./dashboard-page";
import {
  DashboardSettingsFields,
  type DashboardSettingsForm,
} from "./settings-fields";
import {
  type CatalogTeam,
  type SourceCatalog,
  useSourceCatalog,
} from "./source-catalog";
import { TemplateThumbnail } from "./template-thumbnail";

/** The only source a slot could take. It is filled in and shown, but never
 * guessed among several. */
function onlySource(
  { id, accepts }: DashboardPresetSlot,
  { sites, teams }: SourceCatalog,
): DashboardPresetSources[DashboardPresetSlot["id"]] {
  if (accepts.includes("site"))
    return id === "primary" && sites.length === 1
      ? { type: "site", siteId: sites[0]!.id }
      : undefined;
  return teams.length === 1
    ? { type: "team", teamId: teams[0]!.id }
    : undefined;
}

/** What still keeps the dashboard from being created, in words. */
function issueText(
  issues: readonly DashboardPresetIssue[],
  { customDashboards: { create, presets } }: AppMessages,
) {
  if (issues.some(({ code, slot }) => slot && code === "required"))
    return create.sourcesRequired;
  return issues.some(({ slot }) => slot === "secondary")
    ? presets.sameSource
    : presets.invalidCard;
}

export function NewDashboardPage({
  userId,
  teamId,
  teams,
  locale,
  messages,
  links,
}: {
  readonly userId: string;
  /** null creates a personal dashboard. */
  readonly teamId: string | null;
  readonly teams: readonly CatalogTeam[];
  readonly locale: Locale;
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
    DASHBOARD_PRESETS.find((item) => item.id === templateId) ??
    DASHBOARD_PRESETS[0]!;
  const [settings, setSettings] = useState<DashboardSettingsForm>({
    name: "",
    description: "",
    visibility: "private",
  });
  const [chosen, setChosen] = useState<DashboardPresetSources>({});
  const sources = useMemo<DashboardPresetSources>(
    () =>
      Object.fromEntries(
        template.slots.map((slot) => [
          slot.id,
          chosen[slot.id] ?? onlySource(slot, catalog),
        ]),
      ),
    [catalog, chosen, template],
  );
  const templateName = (id: string) =>
    (copy.templates as Record<string, string>)[id] ?? id;

  const built = useMemo(
    () =>
      instantiateDashboardPreset(template, sources, {
        cards: copy.presets.titles,
        titles: copy.templateCardTitles,
        source: catalog.label,
      }),
    [catalog.label, copy, sources, template],
  );
  const problem = built.ok ? null : issueText(built.issues, messages);

  const create = useMutation({
    mutationFn: () => {
      if (!built.ok) throw new Error("template sources are incomplete");
      return createCanvasDashboard({
        teamId,
        name:
          settings.name.trim() ||
          (template.id !== "blank"
            ? templateName(template.id)
            : copy.create.defaultName),
        description: settings.description,
        visibility: teamId ? settings.visibility : "private",
        config: built.config,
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
              count: DASHBOARD_PRESETS.length,
            })}
          </span>
        </div>
        <div
          role="radiogroup"
          aria-label={copy.create.templates}
          className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3"
        >
          {DASHBOARD_PRESETS.map((item) => (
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
              transitionKey={template.slots.map(({ id }) => id).join(",")}
              type="fade"
              duration={0.18}
              initial={false}
            >
              {template.slots.length > 0 ? (
                <div className="space-y-4">
                  <h3 className="text-sm font-medium">{copy.create.sources}</h3>
                  {template.slots.map((slot) => (
                    <div key={slot.id} className="grid gap-3">
                      <SourcePicker
                        label={copy.sourceSlots[slot.id]}
                        placeholder={copy.presets.select}
                        source={sources[slot.id]}
                        accepts={(type) => slot.accepts.includes(type)}
                        catalog={catalog}
                        locale={locale}
                        onChange={(source) =>
                          setChosen((current) => ({
                            ...current,
                            [slot.id]: source,
                          }))
                        }
                      />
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
            transitionKey={problem ?? "ready"}
            type="fade"
            duration={0.18}
            initial={false}
            className="mr-auto text-xs text-muted-foreground"
          >
            {problem}
          </AutoTransition>
          <Button
            type="button"
            disabled={!built.ok || create.isPending}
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
