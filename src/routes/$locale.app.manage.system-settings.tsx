import { useEffect, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@insightflare/ui/alert-dialog";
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
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import { PageHeading } from "@insightflare/ui/page-heading";
import { Spinner } from "@insightflare/ui/spinner";
import {
  RiAddLine,
  RiFileCopyLine,
  RiGlobalLine,
  RiSave3Line,
} from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { toast } from "sonner";

import { AiSettingsClient } from "@/components/dashboard/system-settings/ai-settings-client";
import {
  AnalyticsEngineSettingsClient,
  analyticsEngineSettingsQueryOptions,
} from "@/components/dashboard/system-settings/analytics-engine-settings-client";
import { AutomaticIssueFeedbackSettingsClient } from "@/components/dashboard/system-settings/automatic-issue-feedback-settings-client";
import {
  LoginTurnstileSettingsClient,
  turnstileSettingsQueryOptions,
} from "@/components/dashboard/system-settings/login-turnstile-settings-client";
import { ManualClientRegistrationDialog } from "@/components/dashboard/system-settings/manual-client-registration-dialog";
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
type InstanceClient = {
  id: string;
  name: string;
  redirects: string;
  allowed_scope: string;
  disabled: number;
};
type InstanceData = {
  candidate: string;
  publicOrigin: string | null;
  epoch: string | null;
  clients: InstanceClient[];
};
type InstanceChange =
  | {
      action: "origin";
      publicOrigin: string;
      previous: string | null;
      confirm: true;
    }
  | { action: "disable" | "reset_document"; id: string; confirm: true }
  | {
      action: "register";
      client: {
        client_id: string;
        client_name: string;
        redirect_uris: string[];
        scope: string;
      };
    };

function InstanceSettings() {
  const { locale, messages, dashboardRoot } = Route.useRouteContext();
  const t = messages.integrations;
  const demo = import.meta.env.VITE_DEMO_MODE === "1";
  const [busy, setBusy] = useState(false);
  const [registerOpen, setRegisterOpen] = useState(false);
  const [confirmation, setConfirmation] = useState<Exclude<
    InstanceChange,
    { action: "register" }
  > | null>(null);
  const [demoData, setDemoData] = useState<InstanceData>({
    candidate: "https://demo.insightflare.net",
    publicOrigin: "https://demo.insightflare.net",
    epoch: "demo",
    clients: [],
  });
  useEffect(() => {
    if (demo)
      setDemoData((current) => ({
        ...current,
        candidate: window.location.origin,
      }));
  }, [demo]);
  const path = "/oauth/instance";
  const status = useQuery({
    queryKey: ["instance-settings", dashboardRoot?.user.id],
    enabled: !demo && typeof window !== "undefined",
    retry: false,
    queryFn: async ({ signal }): Promise<InstanceData> => {
      const r = await fetch(path, { signal, cache: "no-store" });
      if (!r.ok) throw Error("unavailable");
      return (await r.json()) as InstanceData;
    },
  });
  const data = demo ? demoData : status.data;
  async function submit(payload: InstanceChange): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    try {
      if (demo) {
        if (
          payload.action === "register" &&
          demoData.clients.some(
            (client) => client.id === payload.client.client_id,
          )
        )
          throw Error("registration_conflict");
        setDemoData((current) => {
          if (payload.action === "origin")
            return {
              ...current,
              publicOrigin: payload.publicOrigin,
              epoch: "demo",
            };
          if (payload.action === "register") {
            const client = payload.client;
            return {
              ...current,
              clients: [
                ...current.clients.filter(
                  (item) => item.id !== client.client_id,
                ),
                {
                  id: client.client_id,
                  name: client.client_name,
                  redirects: JSON.stringify(client.redirect_uris),
                  allowed_scope: client.scope,
                  disabled: 0,
                },
              ],
            };
          }
          return {
            ...current,
            clients: current.clients.flatMap((client) =>
              client.id !== payload.id
                ? [client]
                : payload.action === "reset_document" ||
                    client.id.startsWith("manual:")
                  ? []
                  : [{ ...client, disabled: 1 }],
            ),
          };
        });
      } else {
        const r = await fetch(path, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-insightflare-action": "instance",
          },
          body: JSON.stringify(payload),
        });
        if (!r.ok) throw Error("failed");
      }
      setConfirmation(null);
      toast.success(t.instanceSaved);
      return true;
    } catch {
      toast.error(t.failed);
      return false;
    } finally {
      if (!demo) await status.refetch();
      setBusy(false);
    }
  }
  const configured =
    data?.publicOrigin === data?.candidate && Boolean(data?.publicOrigin);
  return (
    <Card id="instance-info">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <RiGlobalLine className="size-4 shrink-0" />
          {t.instanceTitle}
        </CardTitle>
        <CardDescription>{t.originHint}</CardDescription>
      </CardHeader>
      <CardContent>
        <AutoResizer initial={false} duration={0.24}>
          <AutoTransition
            initial={false}
            transitionKey={
              data ? "ready" : status.isPending ? "loading" : "error"
            }
            type="fade"
            duration={0.2}
          >
            {!data ? (
              status.isPending ? (
                <div className="flex h-28 items-center justify-center">
                  <Spinner className="size-6" aria-label={t.loading} />
                </div>
              ) : (
                <div
                  role="alert"
                  className="flex h-28 flex-col items-center justify-center gap-2 text-sm text-muted-foreground"
                >
                  {t.unavailable}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void status.refetch()}
                  >
                    {messages.notificationCenter.refresh}
                  </Button>
                </div>
              )
            ) : (
              <div className="space-y-4">
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="min-w-0 space-y-2">
                    <Label htmlFor="instance-public-address">
                      {t.publicAddress}
                    </Label>
                    <Input
                      id="instance-public-address"
                      readOnly
                      value={data.publicOrigin ?? ""}
                      placeholder={t.instanceUnconfigured}
                    />
                  </div>
                  {!configured || demo ? (
                    <div className="min-w-0 space-y-2">
                      <Label htmlFor="instance-candidate-address">
                        {t.instanceCandidate}
                      </Label>
                      <Input
                        id="instance-candidate-address"
                        readOnly
                        value={data.candidate}
                      />
                    </div>
                  ) : null}
                </div>
                {!configured && !demo ? (
                  <div className="space-y-3">
                    <p className="text-xs text-muted-foreground">
                      {data.publicOrigin
                        ? t.instanceMismatchHint
                        : t.instanceSetupHint}
                    </p>
                    <Button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        setConfirmation({
                          action: "origin",
                          publicOrigin: data.candidate,
                          previous: data.epoch,
                          confirm: true,
                        })
                      }
                    >
                      {busy ? <Spinner /> : <RiSave3Line />}
                      {data.publicOrigin ? t.changeOrigin : t.useOrigin}
                    </Button>
                  </div>
                ) : (
                  <div className="space-y-4 border-t pt-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        <h3 className="text-sm font-medium">{t.clients}</h3>
                        <p className="text-xs text-muted-foreground">
                          {t.clientManagementHint}
                        </p>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy}
                        onClick={() => setRegisterOpen(true)}
                      >
                        <RiAddLine data-icon="inline-start" />
                        {t.manualRegister}
                      </Button>
                    </div>
                    {data.clients.length === 0 ? (
                      <p className="border border-dashed p-4 text-center text-xs text-muted-foreground">
                        {t.manualClientsEmpty}
                      </p>
                    ) : null}
                    {data.clients.map((client) => (
                      <div
                        key={client.id}
                        className="flex flex-wrap items-center justify-between gap-3 border-b pb-3"
                      >
                        <div className="min-w-0 flex-1 space-y-1 break-all">
                          <p className="font-medium">
                            <bdi>{client.name}</bdi>
                          </p>
                          <div className="flex flex-wrap items-center gap-2">
                            <code className="min-w-0 break-all text-muted-foreground">
                              {client.id}
                            </code>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              aria-label={t.copyClientId}
                              title={t.copyClientId}
                              onClick={async () => {
                                try {
                                  await navigator.clipboard.writeText(
                                    client.id,
                                  );
                                  toast.success(t.clientIdCopied);
                                } catch {
                                  toast.error(t.failed);
                                }
                              }}
                            >
                              <RiFileCopyLine />
                            </Button>
                          </div>
                          <p className="text-muted-foreground">
                            {(JSON.parse(client.redirects) as string[]).join(
                              ", ",
                            )}
                          </p>
                          <p className="text-muted-foreground">
                            {client.allowed_scope}
                          </p>
                        </div>
                        <Button
                          type="button"
                          variant={client.disabled ? "outline" : "destructive"}
                          disabled={busy}
                          onClick={() =>
                            setConfirmation({
                              action: client.disabled
                                ? "reset_document"
                                : "disable",
                              id: client.id,
                              confirm: true,
                            })
                          }
                        >
                          {client.disabled ? t.resetDocument : t.disable}
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </AutoTransition>
        </AutoResizer>
        {configured || demo ? (
          <ManualClientRegistrationDialog
            open={registerOpen}
            messages={messages}
            locale={locale}
            busy={busy}
            onClose={() => setRegisterOpen(false)}
            onRegister={(client) => submit({ action: "register", client })}
          />
        ) : null}

        <AlertDialog
          open={confirmation !== null}
          onOpenChange={(open) => {
            if (!open && !busy) setConfirmation(null);
          }}
        >
          <AlertDialogContent size="sm">
            <AlertDialogHeader>
              <AlertDialogTitle icon={RiGlobalLine}>
                {t.instanceTitle}
              </AlertDialogTitle>
              <AlertDialogDescription className="break-all">
                {confirmation?.action === "origin"
                  ? confirmation.previous
                    ? t.originConfirm
                    : t.instanceInitializeConfirm
                  : confirmation?.action === "disable"
                    ? t.disableConfirm
                    : t.resetDocumentConfirm}
                <span className="mt-2 block text-foreground">
                  {confirmation?.action === "origin"
                    ? confirmation.publicOrigin
                    : confirmation?.id}
                </span>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>
                {messages.systemSettings.cancel}
              </AlertDialogCancel>
              <AlertDialogAction
                variant={
                  confirmation?.action === "disable" ||
                  (confirmation?.action === "origin" && confirmation.previous)
                    ? "destructive"
                    : "default"
                }
                disabled={busy || !confirmation}
                onClick={(event) => {
                  event.preventDefault();
                  if (confirmation) void submit(confirmation);
                }}
              >
                {busy ? <Spinner /> : null}
                {confirmation?.action === "origin"
                  ? confirmation.previous
                    ? t.changeOrigin
                    : t.useOrigin
                  : confirmation?.action === "disable"
                    ? t.disable
                    : t.resetDocument}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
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
      <AiSettingsClient
        locale={locale}
        messages={messages}
        userId={dashboardRoot.user.id}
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
