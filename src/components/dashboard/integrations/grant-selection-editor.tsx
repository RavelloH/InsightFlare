import { useState } from "react";
import { SiteScopeSelector } from "@insightflare/product-ui/site-scope-selector";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Spinner } from "@insightflare/ui/spinner";
import { useInfiniteQuery } from "@tanstack/react-query";

import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { validScopes } from "@/lib/oauth/scopes";

import { PermissionSelector } from "./permission-selector";

export type AccessMode = "sites" | "teams" | "all";
export type Selection = {
  access: { mode: AccessMode; ids: string[] };
  scope: string;
};
export type Choice = {
  id: string;
  name: string;
  domain?: string;
  teamId?: string;
  team?: string;
  role: string;
};
export type ChoicePage = { items: Choice[]; next: string | null };
export type ChoiceLoader = (
  kind: "sites" | "teams",
  after: string,
  q: string,
  signal: AbortSignal,
) => Promise<ChoicePage>;
export function selectionValid(value: Selection, allowEmpty = false) {
  return (
    validScopes(value.scope) &&
    (value.access.mode === "all"
      ? value.access.ids.length === 0
      : (allowEmpty || value.access.ids.length > 0) &&
        value.access.ids.length <= 100)
  );
}
export function GrantSelectionEditor({
  value,
  onChange,
  messages,
  locale,
  allowedScopes,
  systemAdmin,
  disabled = false,
  loadChoices,
  queryId,
  initialChoices = [],
}: {
  value: Selection;
  onChange: (value: Selection) => void;
  messages: AppMessages;
  locale: string;
  allowedScopes: readonly string[];
  systemAdmin: boolean;
  disabled?: boolean;
  loadChoices: ChoiceLoader;
  queryId: string;
  initialChoices?: Choice[];
}) {
  const t = messages.integrations;
  const [q, setQ] = useState("");
  const [known, setKnown] = useState<Record<string, Choice>>(() =>
    Object.fromEntries(initialChoices.map((c) => [c.id, c])),
  );
  const { mode, ids } = value.access;
  const kind = mode === "teams" ? "teams" : "sites";
  const query = useInfiniteQuery({
    queryKey: ["oauth-choices", queryId, kind, q],
    enabled: mode !== "all",
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) =>
      loadChoices(kind, pageParam, q.trim(), signal),
    getNextPageParam: (p) => p.next ?? undefined,
    retry: false,
  });
  const items = query.data?.pages.flatMap((p) => p.items) ?? [];
  const choices = [
    ...new Map(
      [
        ...ids.map((key) => known[key] ?? { id: key, name: key, role: "" }),
        ...items,
      ].map((c) => [c.id, c]),
    ).values(),
  ];
  const choiceStatus = query.isPending
    ? "loading"
    : query.isError
      ? "error"
      : choices.length === 0
        ? "empty"
        : "ready";
  // Animate changes to the result set, not checkbox toggles or search keystrokes.
  const choiceKey = JSON.stringify(choices.map((choice) => choice.id).sort());
  const updateIds = (next: string[]) => {
    if (disabled || next.length > 100) return;
    setKnown((prev) => ({
      ...prev,
      ...Object.fromEntries(choices.map((c) => [c.id, c])),
    }));
    onChange({ ...value, access: { mode, ids: next } });
  };
  const allowed = allowedScopes.filter(
    (s) => s !== "system:read" || systemAdmin,
  );
  return (
    <div className="space-y-5 text-xs">
      <section className="space-y-3 border-t pt-4">
        <h3 className="text-sm font-medium">{t.permissions}</h3>
        <PermissionSelector
          value={value.scope}
          onChange={(scope) => onChange({ ...value, scope })}
          locale={locale}
          allowedScopes={allowed}
          disabled={disabled}
        />
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t.grantRoleHint}
        </p>
      </section>
      <section className="space-y-3 border-t pt-4">
        <h3 className="text-sm font-medium">{t.grantAccess}</h3>
        <Select
          value={mode}
          disabled={disabled}
          onValueChange={(v) => {
            if (v === "sites" || v === "teams" || v === "all") {
              setQ("");
              setKnown({});
              onChange({ ...value, access: { mode: v, ids: [] } });
            }
          }}
        >
          <SelectTrigger aria-label={t.grantAccess} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="sites">{t.grantSites}</SelectItem>
            <SelectItem value="teams">{t.grantTeams}</SelectItem>
            <SelectItem value="all">{t.grantAll}</SelectItem>
          </SelectContent>
        </Select>
        <AutoResizer initial={false}>
          <AutoTransition initial={false} transitionKey={mode} type="fade">
            <div className="space-y-3">
              <p className="text-xs leading-relaxed text-muted-foreground">
                {mode === "all"
                  ? t.grantAllHint
                  : mode === "teams"
                    ? t.grantTeamsHint
                    : t.grantSitesHint}
              </p>
              {mode !== "all" ? (
                <>
                  <Input
                    aria-label={t.grantSearch}
                    placeholder={t.grantSearch}
                    value={q}
                    maxLength={96}
                    onChange={(e) => setQ(e.target.value)}
                  />
                  <AutoResizer initial={false} duration={0.2}>
                    <div
                      className="min-h-14 space-y-3"
                      aria-busy={query.isFetching}
                    >
                      <AutoTransition
                        initial={false}
                        type="fade"
                        duration={0.15}
                        transitionKey={choiceStatus}
                        className="empty:hidden"
                      >
                        {choiceStatus === "loading" ? (
                          <div className="flex min-h-14 w-full items-center justify-center">
                            <Spinner className="text-muted-foreground" />
                          </div>
                        ) : choiceStatus === "error" ? (
                          <div className="flex min-h-14 w-full items-center justify-center">
                            <Button
                              variant="outline"
                              onClick={() => void query.refetch()}
                              disabled={disabled}
                            >
                              {t.retry}
                            </Button>
                          </div>
                        ) : choiceStatus === "empty" ? (
                          <div className="flex min-h-14 w-full items-center justify-center text-center text-muted-foreground">
                            {t.noMatch}
                          </div>
                        ) : null}
                      </AutoTransition>
                      <AutoTransition
                        initial={false}
                        type="fade"
                        duration={0.15}
                        transitionKey={choiceKey}
                        className="space-y-3 empty:hidden"
                      >
                        {choices.length > 0 ? (
                          kind === "sites" ? (
                            Array.from(
                              new Set(choices.map((c) => c.team ?? t.sites)),
                            ).map((team) => (
                              <div key={team} className="space-y-2">
                                <p className="text-xs font-medium text-muted-foreground">
                                  {team}
                                </p>
                                <SiteScopeSelector
                                  explicitSelection
                                  disabled={disabled}
                                  selectedSiteIds={ids}
                                  sites={choices.filter(
                                    (c) => (c.team ?? t.sites) === team,
                                  )}
                                  allSitesLabel={t.dynamic}
                                  ariaLabel={team}
                                  onChange={updateIds}
                                />
                              </div>
                            ))
                          ) : (
                            <SiteScopeSelector
                              explicitSelection
                              disabled={disabled}
                              selectedSiteIds={ids}
                              sites={choices}
                              allSitesLabel={t.allTeams}
                              ariaLabel={t.team}
                              onChange={updateIds}
                            />
                          )
                        ) : null}
                      </AutoTransition>
                      <AutoTransition
                        initial={false}
                        type="fade"
                        duration={0.15}
                        transitionKey={query.hasNextPage ? "more" : "end"}
                        className="empty:hidden"
                      >
                        {query.hasNextPage ? (
                          <Button
                            variant="outline"
                            disabled={disabled || query.isFetchingNextPage}
                            aria-busy={query.isFetchingNextPage}
                            onClick={() => void query.fetchNextPage()}
                            className="w-full"
                          >
                            <AutoTransition
                              as="span"
                              initial={false}
                              type="fade"
                              duration={0.15}
                              transitionKey={
                                query.isFetchingNextPage ? "loading" : "ready"
                              }
                              className="inline-flex items-center justify-center gap-1.5"
                            >
                              {query.isFetchingNextPage ? <Spinner /> : null}
                              <span>{t.next}</span>
                            </AutoTransition>
                          </Button>
                        ) : null}
                      </AutoTransition>
                    </div>
                  </AutoResizer>
                  <AutoTransition
                    initial={false}
                    type="fade"
                    duration={0.15}
                    transitionKey={ids.length}
                    className="text-xs text-muted-foreground"
                  >
                    {formatI18nTemplate(t.grantSelected, { count: ids.length })}
                  </AutoTransition>
                </>
              ) : null}
            </div>
          </AutoTransition>
        </AutoResizer>
      </section>
    </div>
  );
}

export async function fetchChoices(
  endpoint: string,
  kind: "sites" | "teams",
  after: string,
  q: string,
  signal: AbortSignal,
): Promise<ChoicePage> {
  const url = new URL(endpoint, window.location.origin);
  url.searchParams.set("kind", kind);
  url.searchParams.set("after", after);
  url.searchParams.set("q", q);
  const response = await fetch(url, { cache: "no-store", signal });
  if (!response.ok) throw Error("choices");
  return response.json();
}
export const demoChoices: Choice[] = [
  {
    id: "demo-site-001",
    name: "Corporate Website",
    domain: "acme-corp.com",
    teamId: "demo-team-001",
    team: "XEOOS Team",
    role: "owner",
  },
  {
    id: "demo-site-002",
    name: "Documentation",
    domain: "docs.example.com",
    teamId: "demo-team-001",
    team: "XEOOS Team",
    role: "owner",
  },
  {
    id: "demo-preview-shop",
    name: "Shop",
    domain: "shop.example.com",
    teamId: "demo-preview-team",
    team: "Demo Studio",
    role: "member",
  },
];
export const demoTeams: Choice[] = [
  { id: "demo-team-001", name: "XEOOS Team", role: "owner" },
  { id: "demo-preview-team", name: "Demo Studio", role: "member" },
];
export const loadDemoChoices: ChoiceLoader = async (kind, after, q) => {
  const rows = (kind === "sites" ? demoChoices : demoTeams).filter(
    (c) =>
      c.id > after &&
      (c.name + " " + (c.domain ?? "") + " " + (c.team ?? ""))
        .toLowerCase()
        .includes(q.toLowerCase()),
  );
  return { items: rows, next: null };
};
