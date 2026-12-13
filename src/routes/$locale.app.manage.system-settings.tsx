import { useState } from "react";
import { Button } from "@insightflare/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { Input } from "@insightflare/ui/input";
import { PageHeading } from "@insightflare/ui/page-heading";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";

import {
  AnalyticsEngineSettingsClient,
  analyticsEngineSettingsQueryOptions,
} from "@/components/dashboard/system-settings/analytics-engine-settings-client";
import { AutomaticIssueFeedbackSettingsClient } from "@/components/dashboard/system-settings/automatic-issue-feedback-settings-client";
import {
  LoginTurnstileSettingsClient,
  turnstileSettingsQueryOptions,
} from "@/components/dashboard/system-settings/login-turnstile-settings-client";
import {
  emailSettingsQueryOptions,
  NotificationEmailSettingsClient,
} from "@/components/dashboard/system-settings/notification-email-settings-client";
import {
  retentionSettingsQueryOptions,
  ScheduledTaskRetentionSettingsClient,
} from "@/components/dashboard/system-settings/scheduled-task-retention-settings-client";
import { getBrowserQueryClient } from "@/components/query-client-provider";
import {
  loadAnalyticsEngineSnapshot,
  loadLoginTurnstileSnapshot,
  loadNotificationEmailSnapshot,
  loadRetentionSnapshot,
} from "@/lib/dashboard/route-data";
import { dashboardPageTitle } from "@/lib/page-title";
export const Route = createFileRoute("/$locale/app/manage/system-settings")({
  beforeLoad: ({ context }) => {
    if (context.dashboardRoot?.user.systemRole !== "admin") throw notFound();
  },
  loader: ({ context }) => {
    if (!context.dashboardRoot) throw notFound();
    const userId = context.dashboardRoot.user.id;
    if (typeof window === "undefined")
      return {
        analyticsEngine: loadAnalyticsEngineSnapshot().catch(() => null),
        loginTurnstile: loadLoginTurnstileSnapshot().catch(() => null),
        notificationEmail: loadNotificationEmailSnapshot().catch(() => null),
        retention: loadRetentionSnapshot().catch(() => null),
      };
    const queryClient = getBrowserQueryClient();
    void queryClient.prefetchQuery(
      analyticsEngineSettingsQueryOptions(userId, null, true),
    );
    void queryClient.prefetchQuery(
      turnstileSettingsQueryOptions(userId, null, true),
    );
    void queryClient.prefetchQuery(
      emailSettingsQueryOptions(userId, null, true),
    );
    void queryClient.prefetchQuery(
      retentionSettingsQueryOptions(userId, null, true),
    );
    return {
      analyticsEngine: null,
      loginTurnstile: null,
      notificationEmail: null,
      retention: null,
    };
  },
  head: ({ match }) => ({
    meta: [
      {
        title: dashboardPageTitle(
          match.context.messages.systemSettings.title,
          match.context,
        ),
      },
    ],
  }),
  component: Page,
});
function InstanceSettings() {
  const { messages, dashboardRoot } = Route.useRouteContext();
  const t = messages.integrations;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const path = "/oauth/instance";
  const status = useQuery({
    queryKey: ["instance-settings", dashboardRoot?.user.id],
    enabled: typeof window !== "undefined",
    retry: false,
    queryFn: async ({ signal }) => {
      const r = await fetch(path, { signal, cache: "no-store" });
      if (!r.ok) throw Error("unavailable");
      return (await r.json()) as {
        candidate: string;
        publicOrigin: string | null;
        epoch: string | null;
        clients: {
          id: string;
          name: string;
          redirects: string;
          allowed_scope: string;
          disabled: number;
        }[];
      };
    },
  });
  const data = status.data;
  async function submit(payload: object, form?: HTMLFormElement) {
    setBusy(true);
    setFailed(false);
    try {
      const r = await fetch(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-insightflare-action": "instance",
        },
        body: JSON.stringify(payload),
      });
      if (!r.ok) throw Error("failed");
      form?.reset();
    } catch {
      setFailed(true);
    } finally {
      await status.refetch();
      setBusy(false);
    }
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t.instanceTitle}</CardTitle>
        <CardDescription>{t.originHint}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {data ? (
          <>
            <p className="break-all">
              {t.publicAddress} · <code>{data.publicOrigin ?? "—"}</code>
            </p>
            {data.candidate !== data.publicOrigin ? (
              <>
                <code className="block break-all">{data.candidate}</code>
                <Button
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(t.originConfirm + "\n" + data.candidate))
                      void submit({
                        action: "origin",
                        previous: data.epoch,
                        publicOrigin: data.candidate,
                        confirm: true,
                      });
                  }}
                >
                  {t.useOrigin}
                </Button>
              </>
            ) : (
              <>
                <h3 className="font-medium">{t.clients}</h3>
                {data.clients.map((client) => (
                  <div
                    key={client.id}
                    className="flex flex-wrap items-center justify-between gap-2 border-t py-2"
                  >
                    <div className="min-w-0 break-all">
                      <bdi>{client.name}</bdi> · <code>{client.id}</code>
                      <p>
                        {(JSON.parse(client.redirects) as string[]).join(", ")}
                      </p>
                      <code>{client.allowed_scope}</code>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        if (
                          window.confirm(
                            (client.disabled
                              ? t.resetDocumentConfirm
                              : t.disableConfirm) +
                              "\n" +
                              client.id,
                          )
                        )
                          void submit({
                            action: client.disabled
                              ? "reset_document"
                              : "disable",
                            id: client.id,
                            confirm: true,
                          });
                      }}
                    >
                      {client.disabled ? t.resetDocument : t.disable}
                    </Button>
                  </div>
                ))}
                <form
                  className="grid gap-3 sm:grid-cols-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const form = e.currentTarget;
                    const values = new FormData(form);
                    void submit(
                      {
                        action: "register",
                        client: {
                          client_id: "manual:" + values.get("id"),
                          client_name: values.get("name"),
                          redirect_uris: [values.get("redirect")],
                          scope: values.get("scope"),
                        },
                      },
                      form,
                    );
                  }}
                >
                  <label>
                    Client ID · manual:
                    <Input
                      name="id"
                      required
                      pattern="[a-z0-9_\\-]+"
                      maxLength={64}
                    />
                  </label>
                  <label>
                    {t.clientName}
                    <Input name="name" required maxLength={96} />
                  </label>
                  <label>
                    {t.redirect}
                    <Input name="redirect" type="url" required />
                  </label>
                  <label>
                    OAuth scope
                    <Input
                      name="scope"
                      required
                      defaultValue="analytics:read"
                    />
                  </label>
                  <Button className="w-fit" type="submit" disabled={busy}>
                    {t.register}
                  </Button>
                </form>
              </>
            )}
          </>
        ) : (
          <p>{status.isPending ? t.loading : t.unavailable}</p>
        )}
        {failed ? <p role="alert">{t.failed}</p> : null}
      </CardContent>
    </Card>
  );
}
function Page() {
  const { locale, messages, dashboardRoot } = Route.useRouteContext();
  const data = Route.useLoaderData();
  if (!dashboardRoot) throw notFound();
  return (
    <div key={dashboardRoot.user.id} className="space-y-4">
      <PageHeading
        title={messages.systemSettings.title}
        subtitle={messages.systemSettings.subtitle}
      />
      <InstanceSettings key={dashboardRoot.user.id} />
      <AnalyticsEngineSettingsClient
        locale={locale}
        messages={messages}
        userId={dashboardRoot.user.id}
        deferredData={data.analyticsEngine}
      />
      <LoginTurnstileSettingsClient
        messages={messages}
        userId={dashboardRoot.user.id}
        deferredData={data.loginTurnstile}
      />
      <NotificationEmailSettingsClient
        locale={locale}
        messages={messages}
        currentUserEmail={dashboardRoot.user.email}
        showHeading={false}
        userId={dashboardRoot.user.id}
        deferredData={data.notificationEmail}
      />
      <ScheduledTaskRetentionSettingsClient
        messages={messages}
        userId={dashboardRoot.user.id}
        deferredData={data.retention}
      />
      <AutomaticIssueFeedbackSettingsClient
        locale={locale}
        messages={messages}
        userId={dashboardRoot.user.id}
      />
    </div>
  );
}
