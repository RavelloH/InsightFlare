import { useEffect, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Badge } from "@insightflare/ui/badge";
import { Button } from "@insightflare/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { Input } from "@insightflare/ui/input";
import { PageHeading } from "@insightflare/ui/page-heading";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Spinner } from "@insightflare/ui/spinner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@insightflare/ui/table";
import {
  RiApps2Line,
  RiArrowRightSLine,
  RiPlugLine,
  RiSearchLine,
} from "@remixicon/react";
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { toast } from "sonner";

import { ResourceEmptyState } from "@/components/dashboard/common/resource-empty-state";
import {
  demoChoices,
  demoTeams,
  type Selection,
} from "@/components/dashboard/integrations/grant-selection-editor";
import {
  McpClientIcon,
  McpConnection,
} from "@/components/dashboard/integrations/mcp-connection";
import { UserGrantDialog } from "@/components/dashboard/integrations/user-grant-dialog";
import {
  pushUrlWithoutNavigation,
  useLiveSearchParams,
} from "@/lib/dashboard/client/history";
import { canManageTeam } from "@/lib/dashboard/permissions";
import type { DashboardRootContext } from "@/lib/dashboard/server";
import { supported } from "@/lib/oauth/scopes";
import { scope as baseScope } from "@/lib/oauth/scopes";
import { dashboardPageTitle } from "@/lib/page-title";
import Link from "@/lib/router";

export const Route = createFileRoute("/$locale/app/integrations")({
  beforeLoad: ({ context }) => {
    if (!context.dashboardRoot) throw notFound();
  },
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.integrations.title,
          match.context,
        ),
      },
    ],
  }),
  component: Page,
});
interface Grant {
  access: Selection["access"];
  revision: number;
  needsReconnect?: boolean;
  site_count: number;
  team_count: number;
  site_name: string | null;
  team_name: string | null;
  revoked: number;
  clientType?: string;
  demoClientKey?: string;
  resource: string;
  id: string;
  name: string;
  expires_at: number;
  scope: string;
  host: string;
  created_at: number;
  last_used_at: number | null;
  active: number;
}
const endpoint = "/oauth/grants";
const demo = import.meta.env.VITE_DEMO_MODE === "1";
type Team = { id: string; name: string };
type Listing = {
  url: string;
  oauth?: boolean;
  grants: Grant[];
  next: number | null;
};
type Change = { mode: "grant" | "client" };
const demoUrl = "https://demo.insightflare.net/mcp";
function demoSummary(access: Selection["access"]) {
  const sites = demoChoices.filter(
    (c) =>
      access.mode === "all" ||
      access.ids.includes(access.mode === "sites" ? c.id : (c.teamId ?? "")),
  );
  const teams = [...new Set(sites.map((c) => c.teamId))];
  return {
    site_count: sites.length,
    team_count: teams.length,
    site_name: sites[0]?.name ?? null,
    team_name: demoTeams.find((t) => t.id === teams[0])?.name ?? null,
  };
}
function examples() {
  const now = Math.floor(Date.now() / 1000);
  const samples = [
    ["ChatGPT", "chatgpt.com", "analysis:read analysis:write analysis:delete"],
    ["Claude Code", "localhost", "analytics_detail:read journey:read"],
    ["Codex", "localhost", "analysis:read"],
    ["Claude", "claude.ai", ""],
    ["ChatGPT", "chatgpt.com", ""],
    ["Codex", "localhost", ""],
  ];
  return samples.map(([name, host, extra], i): Grant => {
    const sites = demoChoices
      .slice(0, i === 0 || i === 2 ? 3 : 1)
      .map(({ id, name }) => ({ id, name }));
    const access: Selection["access"] =
      i === 2
        ? { mode: "all", ids: [] }
        : i === 1
          ? { mode: "teams", ids: [demoTeams[0].id] }
          : { mode: "sites", ids: sites.map((s) => s.id) };
    return {
      id: String(i),
      name,
      host,
      clientType: [
        "chatgpt",
        "claude-code",
        "codex",
        "claude",
        "chatgpt",
        "codex",
      ][i],
      demoClientKey: [
        "chatgpt",
        "claude-code",
        "codex",
        "claude",
        "chatgpt",
        "codex",
      ][i],
      ...demoSummary(access),
      revision: 1,
      access,
      resource: i === 4 ? "https://demo.insightflare.net/api/v1" : demoUrl,
      scope: [baseScope, extra].filter(Boolean).join(" "),
      active: Number(i < 3 || i === 4),
      revoked: Number(i === 5),
      created_at: now - (i + 2) * 86400,
      last_used_at:
        i === 4 ? null : now - [300, 3600, 7200, 86400, 0, 172800][i],
      expires_at: now + (i === 3 ? -1 : 28 - i) * 86400,
    };
  });
}
function changeExample(rows: Grant[], target: Grant, change: Change) {
  return rows.map((g) => {
    if (
      g.id !== target.id &&
      !(change.mode === "client" && g.demoClientKey === target.demoClientKey)
    )
      return g;
    return { ...g, active: 0, revoked: 1 };
  });
}
function Picker({
  label,
  value,
  options,
  change,
}: {
  label: string;
  value: string;
  options: Team[];
  change: (v: string) => void;
}) {
  return (
    <Select value={value} onValueChange={change}>
      <SelectTrigger className="min-w-0 w-full" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o.id} value={o.id}>
            {o.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
function Page() {
  const { messages, locale, dashboardRoot } = Route.useRouteContext();
  if (!dashboardRoot) throw notFound();
  return (
    <Management
      key={dashboardRoot.user.id}
      root={dashboardRoot}
      locale={locale}
      messages={messages}
    />
  );
}
function Management({
  root,
  locale,
  messages,
}: {
  root: DashboardRootContext;
  locale: string;
  messages: ReturnType<typeof Route.useRouteContext>["messages"];
}) {
  const t = messages.integrations;

  const managed = root.teams.filter((team) =>
    canManageTeam(team.membershipRole, root.user.systemRole),
  );
  const currentTeam = managed[0];
  const liveSearch = useLiveSearchParams();
  const tab = liveSearch.get("tab") === "grants" ? "grants" : "mcp";
  const [currentUrl, setCurrentUrl] = useState<string>();
  useEffect(() => setCurrentUrl(window.location.origin + "/mcp"), []);
  const goMcp = () => {
    const next = new URL(window.location.href);
    next.searchParams.delete("tab");
    pushUrlWithoutNavigation(next.href);
  };
  const [detail, open] = useState("");
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState({
    q: "",
    team: "",
    status: "",
    resourceType: "",
    offset: 0,
  });
  const { q, team, status, offset, resourceType } = filters;
  useEffect(() => {
    const id = setTimeout(
      () =>
        setFilters((prev) =>
          prev.q === search.trim()
            ? prev
            : { ...prev, q: search.trim(), offset: 0 },
        ),
      250,
    );
    return () => clearTimeout(id);
  }, [search]);
  const [rows, setRows] = useState(() => (demo ? examples() : []));
  const [retry, setRetry] = useState(false);
  const cache = useQueryClient();
  const key = ["oauth-grants", root.user.id];
  const query = useQuery({
    queryKey: [...key, filters],
    enabled: !demo,
    retry: false,
    placeholderData: keepPreviousData,
    staleTime: 0,
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({
        offset: String(offset),
        q,
        team,
        status,
        resourceType,
      });
      const response = await fetch(endpoint + "?" + params, {
        signal,
        cache: "no-store",
      });
      if (!response.ok) throw Error(t.unavailable);
      return (await response.json()) as Listing;
    },
  });
  const scenario = demo ? liveSearch.get("preview") : null;
  const failed = demo ? scenario === "error" && !retry : query.isError;
  const data: Listing | undefined = demo
    ? {
        url: scenario === "disabled" ? (currentUrl ?? demoUrl) : demoUrl,
        oauth: scenario !== "disabled" && scenario !== "domain",
        grants:
          scenario === "empty"
            ? []
            : rows.filter(
                (g) =>
                  (!team ||
                    demoChoices.some(
                      (c) =>
                        c.teamId === team &&
                        (g.access.mode === "all" ||
                          g.access.ids.includes(
                            g.access.mode === "sites" ? c.id : (c.teamId ?? ""),
                          )),
                    )) &&
                  (!status || Boolean(g.active) === (status === "active")) &&
                  (!resourceType ||
                    g.resource.endsWith(
                      resourceType === "api" ? "/api/v1" : "/mcp",
                    )) &&
                  g.name.toLowerCase().includes(q.toLowerCase()),
              ),
        next: null,
      }
    : query.data;
  const disabled = data?.oauth === false;
  const mismatch =
    disabled &&
    (demo
      ? scenario === "domain"
      : Boolean(
          currentUrl && new URL(data.url).origin !== new URL(currentUrl).origin,
        ));
  const selected = data?.grants.find((g) => g.id === detail);
  async function save(change: Change) {
    if (!selected) throw Error();
    if (demo) setRows(changeExample(rows, selected, change));
    else {
      const response = await fetch(endpoint, {
        method: "POST",
        body: new URLSearchParams({ id: selected.id, ...change }),
      });
      if (response.status !== 204) throw Error();
      await cache.invalidateQueries({ queryKey: key });
    }
    if (offset) setFilters({ ...filters, offset: 0 });
    toast.success(t.revoked);
  }
  const options = demo ? demoTeams : root.teams;
  const filtered = q || status || team || resourceType || offset;
  const hint = failed
    ? t.unavailable
    : mismatch
      ? t.domain
      : disabled
        ? t.disabled
        : t.addressHint;
  const reset = () => {
    setSearch("");
    setFilters({ team: "", status: "", resourceType: "", q: "", offset: 0 });
  };
  return (
    <div className="space-y-4">
      <PageHeading title={t.title} subtitle={t.subtitle} />
      <AutoResizer initial={false}>
        <AutoTransition initial={false} transitionKey={tab} type="fade">
          {tab === "mcp" ? (
            <McpConnection
              messages={messages}
              locale={locale}
              url={data?.url}
              currentUrl={currentUrl ?? data?.url}
              status={
                failed
                  ? "error"
                  : !data
                    ? "loading"
                    : mismatch
                      ? "domain"
                      : disabled
                        ? "disabled"
                        : "ready"
              }
              demo={demo}
              admin={root.user.systemRole === "admin"}
              keyLink={
                currentTeam
                  ? "/" + locale + "/app/" + currentTeam.slug + "/api-keys"
                  : undefined
              }
              retry={() => (demo ? setRetry(true) : void query.refetch())}
            />
          ) : (
            <Card className="min-w-0">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-sm">
                  <RiApps2Line className="size-4" />
                  {t.apps}
                </CardTitle>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t.grantsHint}
                </p>
              </CardHeader>
              <CardContent
                className="space-y-4"
                aria-busy={!demo && query.isFetching}
              >
                {!disabled ? (
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_11rem_9rem_9rem]">
                    <div className="relative col-span-2 sm:col-span-1">
                      <RiSearchLine className="absolute top-2 left-2 size-4 text-muted-foreground" />
                      <Input
                        className="pl-8"
                        type="search"
                        maxLength={128}
                        placeholder={t.search}
                        aria-label={t.search}
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                      />
                    </div>
                    <Picker
                      label={t.allTeams}
                      value={team || "*"}
                      options={[{ id: "*", name: t.allTeams }, ...options]}
                      change={(v) =>
                        setFilters({
                          ...filters,
                          team: v === "*" ? "" : v,
                          offset: 0,
                        })
                      }
                    />
                    <Picker
                      label={t.allResources}
                      value={resourceType || "*"}
                      options={[
                        { id: "*", name: t.allResources },
                        { id: "mcp", name: "MCP" },
                        { id: "api", name: "REST API" },
                      ]}
                      change={(v) =>
                        setFilters({
                          ...filters,
                          resourceType: v === "*" ? "" : v,
                          offset: 0,
                        })
                      }
                    />
                    <Picker
                      label={t.state}
                      value={status || "*"}
                      options={[
                        { id: "*", name: t.allStates },
                        { id: "active", name: t.active },
                        { id: "inactive", name: t.inactive },
                      ]}
                      change={(v) =>
                        setFilters({
                          ...filters,
                          status: v === "*" ? "" : v,
                          offset: 0,
                        })
                      }
                    />
                  </div>
                ) : null}
                {failed ? (
                  <div
                    role="alert"
                    className="flex min-h-32 items-center justify-center gap-2 text-sm"
                  >
                    <span>{t.unavailable}</span>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        demo ? setRetry(true) : void query.refetch()
                      }
                    >
                      {t.retry}
                    </Button>
                  </div>
                ) : !data ? (
                  <div className="flex h-32 items-center justify-center gap-2 text-sm text-muted-foreground">
                    <Spinner />
                    {t.loading}
                  </div>
                ) : disabled ? (
                  <div className="flex flex-col items-center gap-3 py-6 text-center text-sm">
                    <p>{hint}</p>
                    {mismatch ? (
                      <Button asChild variant="outline">
                        <a
                          href={
                            new URL(
                              "/" + locale + "/app/integrations",
                              data.url,
                            ).href
                          }
                        >
                          {t.openDomain}
                        </a>
                      </Button>
                    ) : root.user.systemRole === "admin" ? (
                      <Button asChild variant="outline">
                        <Link
                          href={"/" + locale + "/app/manage/system-settings"}
                        >
                          {messages.systemSettings.title}
                        </Link>
                      </Button>
                    ) : null}
                  </div>
                ) : !data.grants.length ? (
                  <ResourceEmptyState
                    embedded
                    title={filtered ? t.noMatch : t.empty}
                    description={filtered ? undefined : t.addressHint}
                    icon={<RiPlugLine className="size-6" />}
                    actionLabel={filtered ? t.clear : t.connect}
                    onCreate={filtered ? reset : goMcp}
                  />
                ) : (
                  <>
                    <div
                      className={
                        !demo && query.isPlaceholderData
                          ? "pointer-events-none opacity-50 transition-opacity"
                          : "transition-opacity"
                      }
                    >
                      <Table className="table-fixed">
                        <TableHeader>
                          <TableRow>
                            <TableHead className="w-auto md:w-[24%]">
                              {t.app}
                            </TableHead>
                            <TableHead className="hidden md:table-cell">
                              {t.team} / {t.sites}
                            </TableHead>
                            <TableHead className="hidden w-[17%] md:table-cell">
                              {t.permissions}
                            </TableHead>
                            <TableHead className="hidden w-[17%] lg:table-cell">
                              {t.used}
                            </TableHead>
                            <TableHead className="w-24">{t.state}</TableHead>
                            <TableHead className="w-10">
                              <span className="sr-only">{t.details}</span>
                            </TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {data.grants.map((g) => {
                            const siteCount = g.site_count,
                              teamCount = g.team_count;
                            const teamLabel =
                              g.access.mode === "all"
                                ? t.grantAll
                                : teamCount === 1
                                  ? (g.team_name ?? t.team)
                                  : t.grantTeamCount.replace(
                                      "{count}",
                                      String(teamCount),
                                    );
                            const sites =
                              g.access.mode === "sites"
                                ? siteCount === 1
                                  ? (g.site_name ?? t.sites)
                                  : t.siteCount.replace(
                                      "{count}",
                                      String(siteCount),
                                    )
                                : t.dynamic;
                            const access = /:write|:delete/.test(g.scope)
                              ? t.write
                              : t.read;
                            return (
                              <TableRow
                                key={g.id}
                                className="cursor-pointer"
                                onClick={() => open(g.id)}
                              >
                                <TableCell>
                                  <div className="flex min-w-0 items-center gap-2">
                                    <McpClientIcon
                                      type={g.clientType}
                                      className="size-5 shrink-0"
                                    />
                                    <div className="min-w-0 flex-1">
                                      <div
                                        className="truncate font-medium"
                                        title={t.unverified}
                                      >
                                        <bdi>{g.name}</bdi>
                                      </div>
                                      <div className="truncate text-xs text-muted-foreground">
                                        <bdi>{g.host}</bdi>
                                      </div>
                                      <div className="truncate text-xs text-muted-foreground md:hidden">
                                        {teamLabel} · {sites} · {access}
                                      </div>
                                    </div>
                                  </div>
                                </TableCell>
                                <TableCell className="hidden md:table-cell">
                                  <div className="truncate">{teamLabel}</div>
                                  <div className="truncate text-xs text-muted-foreground">
                                    {sites}
                                  </div>
                                </TableCell>
                                <TableCell className="hidden md:table-cell">
                                  {g.resource.endsWith("/mcp")
                                    ? "MCP"
                                    : "REST API"}{" "}
                                  · {access}
                                </TableCell>
                                <TableCell className="hidden text-muted-foreground lg:table-cell">
                                  {g.last_used_at
                                    ? new Date(
                                        g.last_used_at * 1000,
                                      ).toLocaleDateString(locale)
                                    : t.never}
                                </TableCell>
                                <TableCell>
                                  <Badge
                                    variant={g.active ? "secondary" : "outline"}
                                  >
                                    {g.active
                                      ? t.active
                                      : g.revoked
                                        ? t.revokedState
                                        : g.expires_at * 1000 <= Date.now()
                                          ? t.expired
                                          : t.inactive}
                                  </Badge>
                                </TableCell>
                                <TableCell>
                                  <Button
                                    size="icon-sm"
                                    variant="ghost"
                                    aria-label={
                                      t.details + " " + g.name + " " + g.host
                                    }
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      open(g.id);
                                    }}
                                  >
                                    <RiArrowRightSLine />
                                  </Button>
                                </TableCell>
                              </TableRow>
                            );
                          })}
                        </TableBody>
                      </Table>
                    </div>
                    {offset || data.next ? (
                      <div className="flex justify-end gap-2">
                        <Button
                          variant="outline"
                          disabled={!offset}
                          onClick={() =>
                            setFilters({
                              ...filters,
                              offset: Math.max(0, offset - 50),
                            })
                          }
                        >
                          {t.previous}
                        </Button>
                        <Button
                          variant="outline"
                          disabled={!data.next}
                          onClick={() =>
                            setFilters({ ...filters, offset: data.next ?? 0 })
                          }
                        >
                          {t.next}
                        </Button>
                      </div>
                    ) : null}
                  </>
                )}
              </CardContent>
            </Card>
          )}
        </AutoTransition>
      </AutoResizer>
      {selected ? (
        <UserGrantDialog
          key={selected.id}
          id={selected.id}
          name={selected.name}
          clientType={selected.clientType}
          locale={locale}
          messages={messages}
          close={() => open("")}
          onSaved={() => {
            if (!demo) void cache.invalidateQueries({ queryKey: key });
          }}
          onRevoke={(all) => save({ mode: all ? "client" : "grant" })}
          demoDetail={
            demo
              ? {
                  id: selected.id,
                  name: selected.name,
                  host: selected.host,
                  resource: selected.resource,
                  scope: selected.scope,
                  access: selected.access,
                  revision: selected.revision,
                  editable:
                    !selected.revoked &&
                    selected.expires_at > Date.now() / 1000,
                  createdAt: selected.created_at,
                  lastUsedAt: selected.last_used_at,
                  expiresAt: selected.expires_at,
                  allowedScopes: selected.resource.endsWith("/api/v1")
                    ? ["analytics:read", "analysis:read"]
                    : supported,
                  systemAdmin: true,
                }
              : undefined
          }
          onDemoSave={(value, revision, expand) =>
            setRows((prev) =>
              prev.map((g) =>
                g.id !== selected.id
                  ? g
                  : {
                      ...g,
                      scope: value.scope,
                      access: value.access,
                      revision,
                      needsReconnect: expand || g.needsReconnect,
                      active: expand ? 0 : g.active,
                      ...demoSummary(value.access),
                    },
              ),
            )
          }
        />
      ) : null}
    </div>
  );
}
