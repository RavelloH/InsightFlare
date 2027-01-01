import { lazy, Suspense, useState } from "react";
import { Button } from "@insightflare/ui/button";
import { Spinner } from "@insightflare/ui/spinner";
import {
  RiCheckLine,
  RiDashboardLine,
  RiFilter3Line,
  RiFlagLine,
  RiPriceTag3Line,
} from "@remixicon/react";
import {
  useIsMutating,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";

import { useConversations } from "@/components/dashboard/conversations/conversations-provider";
import { useConversationSites } from "@/components/dashboard/conversations/question-page";
import { Reveal } from "@/components/dashboard/custom-dashboards/canvas-editor-motion";
import {
  ADD_CARDS_KEY,
  cacheSavedDashboard,
  createDashboardWithCards,
} from "@/components/dashboard/custom-dashboards/new-card-dashboard";
import { formatDateSpan } from "@/components/dashboard/shell/dashboard-header-controls/range";
import type {
  AnswerProposal,
  ConversationTurn,
  ProposedChange,
} from "@/lib/ai/conversations";
import { createFunnel } from "@/lib/dashboard/client/data/funnels";
import { createGoal } from "@/lib/dashboard/client/data/goals";
import { describeFilterExpression } from "@/lib/dashboard/filter-description";
import {
  numberFormat,
  percentFormat,
  shortDateTime,
} from "@/lib/dashboard/format";
import {
  analyticsFilterRegistry,
  parseFilterDsl,
} from "@/lib/filter-contract/index";
import { formatI18nTemplate } from "@/lib/i18n/template";
import Link from "@/lib/router";
import { createAnnotation } from "@/lib/site-annotations/client/api";
import { invalidateSiteAnnotations } from "@/lib/site-annotations/client/query";

import type { SiteChange } from "./proposal-editor";

const ProposalEditor = lazy(() =>
  import("./proposal-editor").then(({ ProposalEditor }) => ({
    default: ProposalEditor,
  })),
);
const SaveCardsDialog = lazy(() =>
  import("./save-cards-dialog").then(({ SaveCardsDialog }) => ({
    default: SaveCardsDialog,
  })),
);

type Created = NonNullable<AnswerProposal["created"]>;

const ICONS = {
  goal: RiFlagLine,
  funnel: RiFilter3Line,
  annotation: RiPriceTag3Line,
  dashboard: RiDashboardLine,
};

/** What will be saved, in words, and what it gives on the present data. */
function ChangeDetails({
  change,
  timeZone,
}: {
  change: ProposedChange;
  timeZone: string;
}) {
  const { locale, messages } = useConversations();
  const copy = messages.conversations.proposals;
  const count = (value: number) => numberFormat(locale, value);
  const share = (part: number, whole: number) =>
    whole > 0 ? percentFormat(locale, part / whole) : "–";
  const describe = (filterDsl: string) => {
    try {
      return describeFilterExpression(
        parseFilterDsl(filterDsl, analyticsFilterRegistry).root,
        analyticsFilterRegistry,
        messages,
      );
    } catch {
      return filterDsl;
    }
  };
  if (change.kind === "annotation")
    return (
      <>
        <p className="text-muted-foreground">
          {shortDateTime(locale, change.occurredAt, change.timeZone)}
        </p>
        {change.description ? (
          <p className="break-words whitespace-pre-wrap">
            {change.description}
          </p>
        ) : null}
      </>
    );
  if (change.kind === "dashboard")
    return (
      <p className="break-words text-muted-foreground">
        {formatI18nTemplate(copy.cards, { count: count(change.cards.length) })}
        {": "}
        {change.cards
          .map(({ card }) => card.title)
          .filter(Boolean)
          .join(" · ")}
      </p>
    );
  const { from, to, counts } = change.result;
  const range = formatDateSpan(locale, timeZone, from, to - 1);
  if (change.kind === "goal") {
    const [total = 0, converted = 0] = counts;
    return (
      <>
        <p className="break-words">{describe(change.filterDsl)}</p>
        <p className="text-muted-foreground tabular-nums">
          {formatI18nTemplate(copy.goalResult, {
            range,
            total: count(total),
            count: count(converted),
            rate: share(converted, total),
          })}
        </p>
      </>
    );
  }
  const hours = (change.conversionWindowMs ?? 0) / 3_600_000;
  const inDays = hours >= 24 && hours % 24 === 0;
  const amount = inDays ? hours / 24 : hours;
  const { naturalDescription, advancedEditor } = messages.filterBuilder;
  const unit =
    amount === 1
      ? naturalDescription.singularUnits[inDays ? "d" : "h"]
      : advancedEditor.timeUnits[inDays ? "days" : "hours"];
  return (
    <>
      <ol className="space-y-1.5">
        {change.steps.map(({ id, name, filterDsl }, index) => (
          <li key={id} className="flex items-baseline gap-2">
            <span className="text-muted-foreground tabular-nums">
              {index + 1}.
            </span>
            <span className="min-w-0 flex-1 break-words">
              {name ? `${name} ` : null}
              <span className={name ? "text-muted-foreground" : undefined}>
                {describe(filterDsl)}
              </span>
            </span>
            <span className="tabular-nums">{count(counts[index] ?? 0)}</span>
          </li>
        ))}
      </ol>
      <p className="text-muted-foreground tabular-nums">
        {formatI18nTemplate(
          change.progressionScope === "visitor"
            ? copy.funnelVisitors
            : copy.funnelSessions,
          {
            range,
            rate: share(counts.at(-1) ?? 0, counts[0] ?? 0),
            duration: formatI18nTemplate(naturalDescription.duration, {
              amount: count(amount),
              unit,
            }),
          },
        )}
      </p>
    </>
  );
}

function Proposal({
  conversationId,
  turn,
  proposal,
}: {
  conversationId: string;
  turn: ConversationTurn;
  proposal: AnswerProposal;
}) {
  const { locale, messages, userId, teams, act, takeAlong } =
    useConversations();
  const { sites, nameOf } = useConversationSites();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<boolean>();
  const copy = messages.conversations.proposals;
  const { change, site } = proposal;
  const { timeZone } = turn.page;

  const kept = useMutation({
    // Only the mark in the conversation: what it is about is saved already.
    mutationFn: (created: Created) =>
      act(conversationId, {
        action: "created",
        turnId: turn.id,
        proposalId: proposal.id,
        created,
      }),
    retry: 2,
  });
  const save = useMutation({
    mutationFn: async (next: ProposedChange): Promise<Created> => {
      const { name } = next;
      if (next.kind === "dashboard") {
        const { dashboard } = await createDashboardWithCards(
          next,
          messages.customDashboards.create.defaultName,
        );
        cacheSavedDashboard(queryClient, userId, dashboard);
        return { id: dashboard.id, name: dashboard.name };
      }
      const siteId = site!.id;
      if (next.kind === "annotation") {
        const { description, occurredAt } = next;
        const { id } = await createAnnotation(siteId, {
          title: name,
          description,
          occurredAt,
        });
        void invalidateSiteAnnotations(queryClient, userId, siteId);
        return { id, name };
      }
      if (next.kind === "goal") {
        const { data } = await createGoal(siteId, next);
        void queryClient.invalidateQueries({
          queryKey: ["dashboard", "goals", siteId],
        });
        return { id: data.goal.id, name };
      }
      const { progressionScope, conversionWindowMs, steps } = next;
      const { data } = await createFunnel(siteId, {
        name,
        progressionScope,
        conversionWindowMs,
        steps,
      });
      void queryClient.invalidateQueries({
        queryKey: ["dashboard", "funnels", siteId],
      });
      return { id: data.funnel.id, name };
    },
    onSuccess: (created) => {
      setEditing((open) => open && false);
      kept.mutate(created);
    },
    onError: (error) =>
      toast.error(
        error instanceof Error && error.message ? error.message : copy.failed,
      ),
  });

  // The dialog can be closed while it still saves.
  const adding = useIsMutating({ mutationKey: ADD_CARDS_KEY }) > 0;
  const saving = save.isPending || (change.kind === "dashboard" && adding);
  const created = proposal.created ?? save.data ?? kept.variables;
  const place = sites.find(({ id }) => id === site?.id);
  const team = teams.find(({ id }) => id === place?.teamId);
  const href = !created
    ? null
    : change.kind === "dashboard"
      ? `/${locale}/app/dashboards/${created.id}`
      : change.kind !== "annotation" && place?.slug && team
        ? `/${locale}/app/${team.slug}/${place.slug}/${change.kind}s?detail=${encodeURIComponent(created.id)}`
        : null;
  const Icon = ICONS[change.kind];
  return (
    <section
      aria-label={change.name}
      className="space-y-3 border border-foreground/10 bg-card p-4 text-sm"
    >
      <div className="flex items-start gap-2">
        <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
        <div className="min-w-0 flex-1">
          <p className="font-medium break-words">
            {created?.name ?? change.name}
          </p>
          <p className="text-xs break-words text-muted-foreground">
            {[copy[change.kind], site && (nameOf(site.id) ?? site.name)]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
      </div>
      <Reveal id={created ? "created" : "proposed"} className="space-y-3">
        {created ? (
          <>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <RiCheckLine aria-hidden className="size-4" />
              <span role="status" className="flex-1">
                {copy.created}
              </span>
              {href ? (
                <Button asChild size="sm" variant="outline">
                  <Link href={href} onClick={takeAlong}>
                    {copy.open}
                  </Link>
                </Button>
              ) : null}
            </div>
            {kept.isError && !proposal.created ? (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <p role="alert" className="flex-1">
                  {copy.notNoted}
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => kept.mutate(created)}
                >
                  {messages.conversations.retry}
                </Button>
              </div>
            ) : null}
          </>
        ) : (
          <>
            <div className="space-y-2 text-xs leading-relaxed">
              <ChangeDetails change={change} timeZone={timeZone} />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                disabled={saving}
                onClick={() => save.mutate(change)}
              >
                {saving ? <Spinner data-icon="inline-start" /> : null}
                {copy.create}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={saving}
                onClick={() => setEditing(true)}
              >
                {change.kind === "dashboard" ? copy.choose : copy.edit}
              </Button>
            </div>
          </>
        )}
      </Reveal>
      {editing === undefined ? null : (
        <Suspense>
          {change.kind === "dashboard" ? (
            <SaveCardsDialog
              cards={change.cards}
              name={change.name}
              open={editing}
              onOpenChange={setEditing}
              onAdded={({ id, name }) => kept.mutate({ id, name })}
            />
          ) : (
            <ProposalEditor
              change={change satisfies SiteChange}
              siteId={site!.id}
              timeZone={timeZone}
              open={editing}
              saving={save.isPending}
              onOpenChange={setEditing}
              onSave={(next) => save.mutate(next)}
            />
          )}
        </Suspense>
      )}
    </section>
  );
}

/** What the answer proposes to save. Nothing is saved before the user does. */
export function Proposals({
  conversationId,
  turn,
}: {
  conversationId: string;
  turn: ConversationTurn;
}) {
  const { proposals } = turn;
  return (
    <Reveal
      id={proposals.length > 0 ? "some" : "none"}
      empty={proposals.length === 0}
      pull="-mt-3"
      className="space-y-3"
    >
      {proposals.map((proposal) => (
        <Proposal
          key={proposal.id}
          conversationId={conversationId}
          turn={turn}
          proposal={proposal}
        />
      ))}
    </Reveal>
  );
}
