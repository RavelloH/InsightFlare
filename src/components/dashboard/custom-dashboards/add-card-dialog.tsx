import { useId, useState } from "react";
import { Button } from "@insightflare/ui/button";
import { Label } from "@insightflare/ui/label";
import { RadioGroup, RadioGroupItem } from "@insightflare/ui/radio-group";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@insightflare/ui/responsive-dialog";
import { Spinner } from "@insightflare/ui/spinner";
import { RiAddLine, RiFileCopyLine } from "@remixicon/react";
import { useMutation, useQueries, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import {
  createCanvasDashboard,
  dashboardKeys,
  dashboardListQueryOptions,
  DashboardRequestError,
  getCanvasDashboard,
  updateCanvasDashboard,
} from "@/lib/custom-dashboards/client/api";
import type {
  DashboardCardV2,
  DashboardConfigV2,
} from "@/lib/custom-dashboards/contract/config-v2";
import {
  DASHBOARD_NAME_MAX,
  type DashboardSummary,
} from "@/lib/custom-dashboards/contract/resource";
import type { CardSize } from "@/lib/custom-dashboards/contract/sizes";
import {
  cardFitsTeam,
  withCardCopy,
} from "@/lib/custom-dashboards/editor/copy-card";
import {
  DASHBOARD_PRESETS,
  instantiateDashboardPreset,
} from "@/lib/custom-dashboards/presets/dashboards";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { navigateWithTransition } from "@/lib/page-transition";
import { useRouter } from "@/lib/router";

import { Growing, Reveal } from "./canvas-editor-motion";
import type { SourceCatalog } from "./source-catalog";

/** A new personal dashboard, among the ids of those that exist. */
const NEW = "";

/** The dashboard changed so that the card no longer fits in it. */
class DashboardFullError extends Error {}

function failureText(error: unknown, messages: AppMessages) {
  const { addCard, toasts } = messages.customDashboards;
  if (error instanceof DashboardFullError) return addCard.full;
  if (!(error instanceof DashboardRequestError)) return toasts.saveFailed;
  switch (error.code) {
    case "dashboard_revision_conflict":
      return addCard.conflict;
    case "dashboard_too_large":
      return addCard.full;
    case "dashboard_source_out_of_scope":
      return toasts.outOfScope;
    case "dashboard_incomplete_card":
      return toasts.incomplete;
    default:
      return toasts.saveFailed;
  }
}

export interface AddCardItem {
  readonly cards: readonly {
    readonly card: DashboardCardV2;
    readonly size: CardSize;
  }[];
  /** What they show, as it is titled where they come from. */
  readonly name: string;
}

const withCopies = (config: DashboardConfigV2, { cards }: AddCardItem) =>
  cards.reduce<DashboardConfigV2 | null>(
    (to, { card, size }) => to && withCardCopy(to, card, size),
    config,
  );

/**
 * Puts a copy of one card or several on a dashboard the viewer edits, or on a new one.
 * The dashboard is read again right before it is saved, under the revision
 * just read, so nobody's change is overwritten; the server repeats every
 * access check. The original card is not touched.
 */
export function AddCardDialog({
  item,
  open,
  onOpenChange,
  userId,
  currentId,
  catalog,
  dashboardHref,
  messages,
}: {
  readonly item: AddCardItem | null;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly userId: string;
  /** The dashboard the card is on, which has its own duplicate action. */
  readonly currentId?: string;
  readonly catalog: SourceCatalog;
  /** Absent while leaving the page would lose work: no link is offered. */
  readonly dashboardHref?: (id: string, teamId: string | null) => string;
  readonly messages: AppMessages;
}) {
  const copy = messages.customDashboards.addCard;
  const id = useId();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [target, setTarget] = useState<string>();
  const many = (item?.cards.length ?? 0) > 1;
  const scopes = [
    { teamId: null, name: messages.workspace.personalDashboards },
    ...catalog.teams.map((team) => ({ teamId: team.id, name: team.name })),
  ];
  const lists = useQueries({
    queries: scopes.map(({ teamId }) => ({
      ...dashboardListQueryOptions(userId, teamId),
      enabled: open,
    })),
  });
  const groups = scopes.map((scope, index) => ({
    ...scope,
    fits:
      !item ||
      scope.teamId === null ||
      item.cards.every(({ card }) =>
        cardFitsTeam(card, scope.teamId, catalog.sites),
      ),
    dashboards: (lists[index]?.data?.items ?? []).filter(
      (dashboard) => dashboard.canEdit && dashboard.id !== currentId,
    ),
  }));
  const loading = lists.some(({ isPending }) => isPending);
  const failed = lists.filter(({ isError }) => isError);
  // A choice counts only while its dashboard is still listed and allowed.
  const chosen = groups
    .filter(({ fits }) => fits)
    .flatMap(({ dashboards }) => dashboards)
    .find((dashboard) => dashboard.id === target);
  const ready = Boolean(item) && (target === NEW || Boolean(chosen));

  const add = useMutation({
    mutationFn: async (to: DashboardSummary | undefined) => {
      if (!item) throw new Error("There is no card to add");
      if (!to) {
        const blank = instantiateDashboardPreset(
          DASHBOARD_PRESETS[0]!,
          {},
          { cards: {}, titles: {} },
        );
        const config = blank.ok && withCopies(blank.config, item);
        if (!config) throw new Error("A new dashboard could not be made");
        return createCanvasDashboard({
          teamId: null,
          name: (
            item.name.trim() || messages.customDashboards.create.defaultName
          ).slice(0, DASHBOARD_NAME_MAX),
          description: "",
          visibility: "private",
          config,
        });
      }
      const { dashboard } = await getCanvasDashboard(to.id);
      const config = withCopies(dashboard.config, item);
      if (!config) throw new DashboardFullError();
      return updateCanvasDashboard(to.id, {
        expectedRevision: dashboard.revision,
        config,
      });
    },
    onSuccess: ({ dashboard }) => {
      queryClient.setQueryData(
        dashboardKeys.canvasDetail(userId, dashboard.id),
        { dashboard },
      );
      void queryClient.invalidateQueries({
        queryKey: [...dashboardKeys.all(userId), "list"],
      });
      setTarget(undefined);
      onOpenChange(false);
      const href = dashboardHref?.(dashboard.id, dashboard.teamId);
      toast.success(
        formatI18nTemplate(many ? copy.addedMany : copy.added, {
          name: dashboard.name,
        }),
        href
          ? {
              action: {
                label: copy.open,
                onClick: () => navigateWithTransition(router, href),
              },
            }
          : undefined,
      );
    },
    onError: (error) => toast.error(failureText(error, messages)),
  });

  const option = (value: string, label: string, disabled = false) => (
    <Label
      key={value}
      htmlFor={`${id}-${value}`}
      className="flex min-w-0 items-center gap-2 py-1.5 font-normal has-disabled:opacity-60"
    >
      <RadioGroupItem
        id={`${id}-${value}`}
        value={value}
        disabled={disabled || add.isPending}
      />
      <span className="truncate">{label}</span>
    </Label>
  );
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent
        className="flex flex-col gap-0 overflow-hidden p-0"
        desktopClassName="max-w-md"
      >
        <div className="shrink-0 border-b p-4 sm:p-6">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle icon={RiFileCopyLine}>
              {many ? copy.titleMany : copy.title}
            </ResponsiveDialogTitle>
            <ResponsiveDialogDescription>
              {copy.description}
            </ResponsiveDialogDescription>
          </ResponsiveDialogHeader>
        </div>
        <ResponsiveDialogBody className="p-4 sm:p-6">
          <Growing className="space-y-4">
            {item?.name ? (
              <p className="truncate text-sm font-medium">{item.name}</p>
            ) : null}
            <RadioGroup
              aria-label={copy.title}
              value={target ?? null}
              onValueChange={setTarget}
              className="gap-4"
            >
              {option(NEW, copy.newDashboard)}
              {groups.map(({ teamId, name, fits, dashboards }) =>
                dashboards.length ? (
                  <div
                    key={teamId ?? ""}
                    role="group"
                    aria-label={name}
                    className="min-w-0"
                  >
                    <p className="text-xs text-muted-foreground">{name}</p>
                    {fits ? null : (
                      <p className="mt-1 text-xs text-muted-foreground">
                        {copy.outOfTeam}
                      </p>
                    )}
                    {dashboards.map((dashboard) =>
                      option(dashboard.id, dashboard.name, !fits),
                    )}
                  </div>
                ) : null,
              )}
            </RadioGroup>
            <Reveal
              id={loading ? "loading" : failed.length ? "failed" : "ready"}
              empty={!loading && !failed.length}
              pull="-mt-4"
            >
              {loading ? (
                <p role="status" className="text-xs text-muted-foreground">
                  {messages.common.loading}
                </p>
              ) : failed.length ? (
                <p role="alert" className="text-xs text-destructive">
                  {messages.customDashboards.presets.loadFailed}{" "}
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    onClick={() =>
                      failed.forEach((list) => void list.refetch())
                    }
                  >
                    {messages.customDashboards.presets.retry}
                  </Button>
                </p>
              ) : null}
            </Reveal>
            <p className="text-xs text-muted-foreground">{copy.context}</p>
          </Growing>
        </ResponsiveDialogBody>
        <ResponsiveDialogFooter className="shrink-0 border-t p-4 sm:p-6">
          <Button
            type="button"
            disabled={!ready || add.isPending}
            onClick={() => add.mutate(chosen)}
          >
            {add.isPending ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <RiAddLine data-icon="inline-start" />
            )}
            {many ? copy.confirmMany : copy.confirm}
          </Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}
