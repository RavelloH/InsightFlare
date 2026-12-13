import { useState } from "react";
import { Button } from "@insightflare/ui/button";
import { RiFileCopyLine, RiPlugLine } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";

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
  dynamic_team: number;
  resource: string;
  id: string;
  name: string;
  team: string;
  site: string | null;
  sites: { id: string; name: string }[];
  expires_at: number;
  scope: string;
  host: string;
  created_at: number;
  last_used_at: number | null;
  active: number;
}
const endpoint = "/oauth/grants";
function Page() {
  const { messages, locale, dashboardRoot } = Route.useRouteContext();
  const t = messages.integrations;
  const [offset, setOffset] = useState(0);
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const grants = useQuery({
    queryKey: ["oauth-grants", dashboardRoot?.user.id, offset],
    queryFn: async ({ signal }) => {
      const response = await fetch(endpoint + "?offset=" + offset, {
        signal,
        cache: "no-store",
      });
      if (!response.ok)
        throw Error(response.status === 404 ? "disabled" : "unavailable");
      return (await response.json()) as {
        url: string;
        oauth?: boolean;
        grants: Grant[];
        next: number | null;
      };
    },
    retry: false,
    staleTime: 0,
  });
  if (!dashboardRoot) throw notFound();
  async function updateGrant(
    id: string,
    mode: "client" | "grant" | "restrict" | "remove_site",
    details: Record<string, string> = {},
    label?: string,
  ) {
    if (
      !window.confirm(
        label
          ? t.remove + " " + label + "?"
          : mode === "restrict"
            ? t.restrictConfirm
            : mode === "client"
              ? t.confirmAll
              : t.confirm,
      )
    )
      return;
    setPending(true);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        body: new URLSearchParams({ id, mode, ...details }),
      });
      if (!response.ok) throw Error();
      await grants.refetch();
      setNotice(
        label ? t.updated : mode === "restrict" ? t.restricted : t.revoked,
      );
    } catch {
      setNotice(t.failed);
    } finally {
      setPending(false);
    }
  }
  const date = (value: number) => new Date(value * 1000).toLocaleString(locale);
  const data = grants.data;
  return (
    <main className="mx-auto w-full max-w-4xl space-y-8 px-4 py-8 sm:px-8">
      <h1 className="flex items-center gap-3 text-2xl font-semibold tracking-tight">
        <RiPlugLine className="size-6" />
        {t.title}
      </h1>
      <section className="space-y-3">
        <h2 className="text-lg font-medium">MCP Server</h2>
        {data ? (
          <>
            <div className="flex items-center gap-3 rounded-lg border bg-muted/40 p-2 pl-4">
              <code className="min-w-0 flex-1 break-all text-sm">
                {data.url}
              </code>
              <Button
                size="sm"
                variant="outline"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(data.url);
                    setNotice(t.copied);
                  } catch {
                    setNotice(t.failed);
                  }
                }}
              >
                <RiFileCopyLine />
                {t.copy}
              </Button>
            </div>
            <p className="text-sm text-muted-foreground">
              {data.oauth === false ? t.disabled : t.instructions}
            </p>
            {data.oauth === false &&
            dashboardRoot?.user.systemRole === "admin" ? (
              <Link href={`/${locale}/app/manage/system-settings`}>
                {messages.systemSettings.title} · {t.instanceTitle}
              </Link>
            ) : null}
            {data.oauth === false ? null : (
              <p className="text-sm text-muted-foreground">
                {t.documentClients}
              </p>
            )}
            {data.oauth === false ? null : (
              <p className="text-sm text-muted-foreground">{t.reconnect}</p>
            )}
          </>
        ) : (
          <p role="status">
            {grants.isPending
              ? t.loading
              : grants.error?.message === "disabled"
                ? t.disabled
                : t.unavailable}
          </p>
        )}
      </section>
      <p aria-live="polite" className="text-sm">
        {notice}
      </p>
      <section className="space-y-3">
        <h2 className="text-lg font-medium">{t.apps}</h2>
        {data?.grants.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t.empty}</p>
        ) : null}
        {data?.grants.map((g) => (
          <article key={g.id} className="space-y-2 border-t py-4 text-sm">
            <h3 className="font-semibold">
              <bdi>{g.name}</bdi> · {t.unverified}
            </h3>
            <p className="break-all">
              {g.team} / {g.dynamic_team ? t.futureSites : (g.site ?? "—")} ·{" "}
              <code>{g.scope}</code>
            </p>
            <p className="break-all text-muted-foreground">
              {g.host} → {g.resource}
            </p>
            <p>
              {t.created} {date(g.created_at)} · {t.used}{" "}
              {g.last_used_at ? date(g.last_used_at) : "—"}
            </p>
            <p>
              {t.expires} {date(g.expires_at)}
            </p>
            {g.active ? (
              <div className="flex flex-wrap gap-2">
                {!g.dynamic_team && g.sites.length > 1
                  ? g.sites.map((site) => (
                      <Button
                        size="sm"
                        variant="outline"
                        key={site.id}
                        disabled={pending}
                        onClick={() =>
                          void updateGrant(
                            g.id,
                            "remove_site",
                            { site: site.id },
                            site.name,
                          )
                        }
                      >
                        {t.remove} {site.name}
                      </Button>
                    ))
                  : null}
                {g.scope
                  .split(" ")
                  .filter((s) => s !== "analytics:read")
                  .map((s) => (
                    <Button
                      size="sm"
                      variant="outline"
                      key={s}
                      disabled={pending}
                      onClick={() =>
                        void updateGrant(
                          g.id,
                          "restrict",
                          {
                            scope: g.scope
                              .split(" ")
                              .filter(
                                (key) =>
                                  key !== s &&
                                  (s !== "analytics_detail:read" ||
                                    key !== "journey:read") &&
                                  (s !== "analysis:read" ||
                                    ![
                                      "analysis:write",
                                      "analysis:delete",
                                    ].includes(key)),
                              )
                              .join(" "),
                          },
                          s === "analytics_detail:read" &&
                            g.scope.includes("journey:read")
                            ? "analytics_detail:read, journey:read"
                            : s === "analysis:read"
                              ? g.scope
                                  .split(" ")
                                  .filter((key) => key.startsWith("analysis:"))
                                  .join(", ")
                              : s,
                        )
                      }
                    >
                      {t.remove} {s}
                    </Button>
                  ))}
                {g.scope !== "analytics:read" ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() => void updateGrant(g.id, "restrict")}
                  >
                    {t.restrict}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  onClick={() => void updateGrant(g.id, "grant")}
                >
                  {t.revoke}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={pending}
                  onClick={() => void updateGrant(g.id, "client")}
                >
                  {t.revokeAll}
                </Button>
              </div>
            ) : (
              <span>{t.inactive}</span>
            )}
          </article>
        ))}
        {offset > 0 ? (
          <Button
            variant="outline"
            onClick={() => setOffset(Math.max(0, offset - 50))}
          >
            {t.previous}
          </Button>
        ) : null}
        {data?.next ? (
          <Button variant="outline" onClick={() => setOffset(data.next ?? 0)}>
            {t.next}
          </Button>
        ) : null}
      </section>
      <section className="space-y-3 border-t pt-5">
        <h2 className="text-lg font-medium">{t.developer}</h2>
        <div className="flex flex-wrap gap-4 text-sm underline underline-offset-4">
          <a href="/.well-known/openapi.json">OpenAPI</a>
          <a href="/.well-known/skills.json">Skills</a>
          {dashboardRoot.teams.map((team) => (
            <Link key={team.id} href={`/${locale}/app/${team.slug}/api-keys`}>
              {team.name} · API Keys
            </Link>
          ))}
        </div>
      </section>
    </main>
  );
}
