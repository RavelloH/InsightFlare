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
  resource: string;
  id: string;
  name: string;
  team: string;
  site: string | null;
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
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const grants = useQuery({
    queryKey: ["oauth-grants", dashboardRoot?.user.id],
    queryFn: async ({ signal }) => {
      const response = await fetch(endpoint, { signal, cache: "no-store" });
      if (!response.ok) throw Error("unavailable");
      return (await response.json()) as { url: string; grants: Grant[] };
    },
    retry: false,
    staleTime: 0,
  });
  if (!dashboardRoot) throw notFound();
  async function updateGrant(
    id: string,
    mode: "client" | "grant" | "restrict",
  ) {
    if (
      !window.confirm(
        mode === "restrict"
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
        body: new URLSearchParams({ id, mode }),
      });
      if (!response.ok) throw Error();
      await grants.refetch();
      setNotice(mode === "restrict" ? t.restricted : t.revoked);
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
            <p className="text-sm text-muted-foreground">{t.instructions}</p>
          </>
        ) : (
          <p role="status">{grants.isPending ? t.loading : t.unavailable}</p>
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
              {g.team} / {g.site ?? "—"} · <code>{g.scope}</code>
            </p>
            <p className="break-all text-muted-foreground">
              {g.host} → {g.resource}
            </p>
            <p>
              {t.created} {date(g.created_at)} · {t.used}{" "}
              {g.last_used_at ? date(g.last_used_at) : "—"}
            </p>
            {g.active ? (
              <div className="flex flex-wrap gap-2">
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
