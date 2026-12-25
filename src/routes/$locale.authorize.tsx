import { useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { Spinner } from "@insightflare/ui/spinner";
import { RiShieldCheckLine } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { AuthPageActions } from "@/components/auth/auth-page-actions";
import {
  fetchChoices,
  GrantSelectionEditor,
  loadDemoChoices,
  type Selection,
  selectionValid,
} from "@/components/dashboard/integrations/grant-selection-editor";
import { initialScopeSelection, scope, supported } from "@/lib/oauth/scopes";
import { dashboardPageTitle } from "@/lib/page-title";

export const Route = createFileRoute("/$locale/authorize")({
  validateSearch: (search: Record<string, unknown>) => ({
    handle:
      typeof search.handle === "string" &&
      /^[A-Za-z0-9_-]{43}$/.test(search.handle)
        ? search.handle
        : undefined,
  }),
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.integrations.consentTitle,
          match.context,
        ),
      },
      { name: "referrer", content: "no-referrer" },
      { name: "robots", content: "noindex,nofollow" },
    ],
  }),
  component: Page,
});
type Info = {
  name: string;
  host: string;
  resource: string;
  account: string;
  allowedScopes: string[];
  requestedScopes: string[];
  systemAdmin: boolean;
};
const demoInfo: Info = {
  name: "ChatGPT",
  host: "chatgpt.com",
  resource: "https://demo.insightflare.net/mcp",
  account: "Demo User",
  allowedScopes: supported,
  requestedScopes: [scope],
  systemAdmin: true,
};
function Page() {
  const { locale, messages } = Route.useRouteContext();
  const t = messages.integrations;
  const { handle } = Route.useSearch();
  const demo = import.meta.env.VITE_DEMO_MODE === "1";
  const endpoint = "/oauth/consent?handle=" + encodeURIComponent(handle ?? "");
  const query = useQuery({
    queryKey: ["oauth-consent", handle],
    enabled: !!handle && !demo,
    retry: false,
    queryFn: async ({ signal }) => {
      const res = await fetch(endpoint, { signal, cache: "no-store" });
      if (!res.ok) throw Error("consent");
      return (await res.json()) as Info;
    },
  });
  const info = demo ? demoInfo : query.data;
  // Initialize from the fetched request once per handle; refetches must not overwrite edits.
  const key = demo ? "demo" : (handle ?? "");
  const [draft, setDraft] = useState<{ key: string; value: Selection } | null>(
    null,
  );
  const value: Selection =
    draft?.key === key
      ? draft.value
      : {
          access: { mode: "sites", ids: [] },
          scope: initialScopeSelection(
            info?.requestedScopes ?? [],
            info?.allowedScopes ?? [scope],
            info?.systemAdmin ?? false,
          ),
        };
  const setValue = (value: Selection) => setDraft({ key, value });
  const [submitting, setSubmitting] = useState<"approve" | "deny" | null>(null);
  const busy = submitting !== null;
  const [error, setError] = useState(false);
  const [done, setDone] = useState<"approve" | "deny" | null>(null);
  async function submit(decision: "approve" | "deny") {
    if (busy || !info || (decision === "approve" && !selectionValid(value)))
      return;
    setError(false);
    setSubmitting(decision);
    try {
      if (demo) {
        setDone(decision);
        return;
      }
      const response = await fetch("/oauth/consent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          handle,
          decision,
          ...(decision === "approve" ? { selection: value } : {}),
        }),
      });
      if (!response.ok) throw Error("submit");
      const result = (await response.json()) as { redirect: string };
      window.location.assign(result.redirect);
    } catch {
      setError(true);
    } finally {
      setSubmitting(null);
    }
  }
  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="grid min-h-svh place-items-center p-4 outline-none"
    >
      <AutoResizer className="w-full max-w-lg" initial={false} duration={0.24}>
        <Card className="w-full">
          <CardHeader className="space-y-2">
            <div className="flex w-full items-center justify-center py-8 text-4xl text-primary">
              {messages.appName}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle
                asChild
                className="inline-flex items-center gap-2 text-xl"
              >
                <h1>
                  <RiShieldCheckLine aria-hidden="true" className="size-5" />
                  {t.consentTitle}
                </h1>
              </CardTitle>
              <AuthPageActions
                locale={locale}
                messages={messages}
                buildHref={(lang) =>
                  "/" +
                  lang +
                  "/authorize" +
                  (demo || !handle
                    ? ""
                    : "?handle=" + encodeURIComponent(handle))
                }
              />
            </div>
            <CardDescription>{t.consentSubtitle}</CardDescription>
          </CardHeader>
          <CardContent className="pb-8">
            <AutoTransition
              initial={false}
              transitionKey={
                done ??
                (info
                  ? "form"
                  : query.isPending && handle
                    ? "loading"
                    : "error")
              }
              type="fade"
              duration={0.15}
            >
              <div className="space-y-5">
                {done ? (
                  <div className="space-y-3">
                    <h2 className="text-sm font-medium">
                      {done === "approve" ? t.grantPreviewDone : t.grantDenied}
                    </h2>
                    <p className="text-xs text-muted-foreground">
                      {t.grantPreviewSafe}
                    </p>
                    <Button variant="outline" onClick={() => setDone(null)}>
                      {t.retry}
                    </Button>
                  </div>
                ) : info ? (
                  <>
                    <section className="space-y-3">
                      <h2 className="text-sm font-medium">{t.grantInfo}</h2>
                      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-xs">
                        {[
                          [t.app, info.name],
                          [t.grantAccount, info.account],
                          ["URL", info.resource],
                          [t.callback, info.host],
                        ].map(([k, v]) => (
                          <div key={k} className="contents">
                            <dt className="text-muted-foreground">{k}</dt>
                            <dd className="break-words text-right">
                              <bdi>{v}</bdi>
                            </dd>
                          </div>
                        ))}
                      </dl>
                    </section>
                    <GrantSelectionEditor
                      value={value}
                      onChange={setValue}
                      messages={messages}
                      locale={locale}
                      allowedScopes={info.allowedScopes}
                      systemAdmin={info.systemAdmin}
                      disabled={busy}
                      loadChoices={
                        demo
                          ? loadDemoChoices
                          : (...args) => fetchChoices(endpoint, ...args)
                      }
                      queryId={demo ? "demo-consent" : (handle ?? "")}
                    />
                    <div className="border-t pt-4">
                      <AutoResizer initial={false} duration={0.2}>
                        <AutoTransition
                          initial={false}
                          type="fade"
                          duration={0.15}
                          transitionKey={error ? "error" : "idle"}
                        >
                          {error ? (
                            <p
                              role="alert"
                              className="pb-3 text-xs text-destructive"
                            >
                              {t.failed}
                            </p>
                          ) : null}
                        </AutoTransition>
                      </AutoResizer>
                      <div className="grid grid-cols-2 gap-2">
                        <Button
                          variant="outline"
                          disabled={busy}
                          aria-busy={submitting === "deny"}
                          onClick={() => void submit("deny")}
                        >
                          <AutoTransition
                            as="span"
                            initial={false}
                            type="fade"
                            duration={0.15}
                            transitionKey={
                              submitting === "deny" ? "loading" : "ready"
                            }
                            className="inline-flex items-center justify-center gap-1.5"
                          >
                            {submitting === "deny" ? <Spinner /> : null}
                            <span>{t.grantDeny}</span>
                          </AutoTransition>
                        </Button>
                        <Button
                          disabled={busy || !selectionValid(value)}
                          aria-busy={submitting === "approve"}
                          onClick={() => void submit("approve")}
                        >
                          <AutoTransition
                            as="span"
                            initial={false}
                            type="fade"
                            duration={0.15}
                            transitionKey={
                              submitting === "approve" ? "loading" : "ready"
                            }
                            className="inline-flex items-center justify-center gap-1.5"
                          >
                            {submitting === "approve" ? <Spinner /> : null}
                            <span>{t.grantAllow}</span>
                          </AutoTransition>
                        </Button>
                      </div>
                    </div>
                  </>
                ) : handle && query.isPending ? (
                  <div className="flex min-h-14 items-center justify-center py-6">
                    <Spinner />
                  </div>
                ) : (
                  <p role="alert" className="text-xs text-muted-foreground">
                    {t.unavailable}
                  </p>
                )}
              </div>
            </AutoTransition>
          </CardContent>
        </Card>
      </AutoResizer>
    </main>
  );
}
