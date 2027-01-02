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
  AlertDialogTrigger,
} from "@insightflare/ui/alert-dialog";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Badge } from "@insightflare/ui/badge";
import { Button } from "@insightflare/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { Spinner } from "@insightflare/ui/spinner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@insightflare/ui/table";
import { TableActionButton } from "@insightflare/ui/table-action-button";
import {
  RiAddLine,
  RiCloseLine,
  RiDeleteBinLine,
  RiEditLine,
  RiMailSendLine,
  RiSendPlaneLine,
} from "@remixicon/react";
import { toast } from "sonner";

import { ResourceEmptyState } from "@/components/dashboard/common/resource-empty-state";
import { useAccountPreferences } from "@/components/time-zone-provider";
import { intlLocale } from "@/lib/dashboard/format";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type { NotificationSendResult } from "@/lib/notifications/edge/outbound";

import { ChannelDialog, type ChannelDialogProps } from "./channel-dialog";
import {
  channelProblem,
  type NotificationChannel,
  type NotificationChannelProvider,
} from "./model";

export function NotificationChannelsCard({
  locale,
  messages,
  teamId,
  teams,
  sites,
  sitesReady,
  channels,
  enabled,
  loading,
  failed,
  reload,
  className,
}: {
  locale: Locale;
  messages: AppMessages;
  teamId?: string;
  /** Given for the person's own channels, which no rule refers to. */
  teams?: ChannelDialogProps["teams"];
  sites: ChannelDialogProps["sites"];
  sitesReady?: boolean;
  className?: string;
  channels: NotificationChannel[];
  /** While switched off, what exists can still be renamed, paused or deleted. */
  enabled: boolean;
  loading: boolean;
  failed: boolean;
  reload: () => Promise<unknown>;
}) {
  const copy = messages.notificationChannels;
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<NotificationChannel>();
  const [testingId, setTestingId] = useState("");
  const { timeZone } = useAccountPreferences();
  const time = new Intl.DateTimeFormat(intlLocale(locale), {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone,
  });

  const edit = (channel?: NotificationChannel) => {
    setEditing(channel);
    setOpen(true);
  };

  async function test(channel: NotificationChannel) {
    if (testingId) return;
    setTestingId(channel.id);
    try {
      const result = await requestAdminService<NotificationSendResult>(
        "notification-channels/test",
        { method: "POST", body: { channelId: channel.id } },
      );
      if (result.outcome === "accepted") toast.success(copy.testSent);
      else if (result.outcome === "unknown") toast.warning(copy.testUnknown);
      else {
        toast.error(
          formatI18nTemplate(copy.testFailed, {
            status: result.status ?? "-",
          }),
        );
      }
    } catch (error) {
      toast.error(
        channelProblem(error).kind === "testWait"
          ? copy.testWait
          : formatI18nTemplate(copy.testFailed, { status: "-" }),
      );
    } finally {
      setTestingId("");
    }
  }

  async function remove(channel: NotificationChannel) {
    try {
      await requestAdminService("notification-channels", {
        method: "DELETE",
        params: { id: channel.id },
      });
      toast.success(copy.deleted);
    } catch (error) {
      toast.error(
        channelProblem(error).kind === "inUse" ? copy.inUse : copy.deleteFailed,
      );
    }
    await reload();
  }

  const scope = ({ scope: { teamIds, siteIds } }: NotificationChannel) => {
    const inSites =
      siteIds === null
        ? copy.allSites
        : formatI18nTemplate(copy.siteCount, { count: siteIds.length });
    if (!teams) return inSites;
    const inTeams =
      teamIds === null
        ? copy.allTeams
        : formatI18nTemplate(copy.teamCount, { count: teamIds.length });
    return `${inTeams} · ${inSites}`;
  };

  // With channels switched off and none saved there is nothing to offer. That is
  // only known once loaded, so the card folds away and then gives up its slot.
  const off = !loading && !failed && !enabled && channels.length === 0;
  const [gone, setGone] = useState(off);
  if (gone && !off) setGone(false);
  useEffect(() => {
    if (!off) return;
    const timer = setTimeout(() => setGone(true), 500);
    return () => clearTimeout(timer);
  }, [off]);
  if (gone) return null;

  const state = loading
    ? "loading"
    : failed
      ? "failed"
      : channels.length === 0
        ? "empty"
        : "table";

  return (
    <AutoResizer duration={0.2} className={className}>
      <AutoTransition
        transitionKey={off ? "off" : "card"}
        duration={0.2}
        initial={false}
      >
        {off ? null : (
          <Card>
            <CardHeader>
              <CardTitle className="inline-flex items-center gap-2">
                <RiSendPlaneLine className="size-4" />
                {copy.title}
              </CardTitle>
              <CardDescription>
                {teams ? copy.personalSubtitle : copy.subtitle}
              </CardDescription>
              {loading || failed || enabled ? (
                <CardAction>
                  <Button
                    variant="outline"
                    disabled={!enabled}
                    onClick={() => edit()}
                  >
                    <RiAddLine data-icon="inline-start" />
                    {copy.add}
                  </Button>
                </CardAction>
              ) : null}
            </CardHeader>
            <CardContent>
              <AutoResizer duration={0.2}>
                <AutoTransition
                  transitionKey={state}
                  duration={0.18}
                  type="fade"
                  initial={false}
                >
                  {state === "loading" ? (
                    <div
                      className="flex h-40 items-center justify-center text-sm text-muted-foreground"
                      aria-busy="true"
                    >
                      <Spinner className="mr-2 size-4" />
                      {messages.common.loading}
                    </div>
                  ) : state === "failed" ? (
                    <div className="flex h-40 items-center justify-center text-sm text-muted-foreground">
                      {copy.loadFailed}
                    </div>
                  ) : state === "empty" ? (
                    <ResourceEmptyState
                      embedded
                      title={copy.empty}
                      icon={<RiSendPlaneLine className="size-6" />}
                      actionLabel={copy.add}
                      onCreate={enabled ? () => edit() : undefined}
                    />
                  ) : (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>{copy.columns.name}</TableHead>
                          <TableHead>{copy.columns.platform}</TableHead>
                          <TableHead>
                            {teams ? copy.columns.range : copy.columns.scope}
                          </TableHead>
                          {teams ? null : (
                            <TableHead>{copy.columns.rules}</TableHead>
                          )}
                          <TableHead>{copy.columns.status}</TableHead>
                          <TableHead>{copy.columns.lastDelivery}</TableHead>
                          <TableHead className="text-right">
                            {copy.columns.action}
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {channels.map((channel) => (
                          <TableRow key={channel.id}>
                            <TableCell>
                              <div className="font-medium">{channel.name}</div>
                              <div className="font-mono text-muted-foreground">
                                {channel.hint}
                              </div>
                            </TableCell>
                            <TableCell>
                              {copy.providers[
                                channel.provider as NotificationChannelProvider
                              ] ?? channel.provider}
                            </TableCell>
                            <TableCell>{scope(channel)}</TableCell>
                            {teams ? null : (
                              <TableCell
                                className="max-w-56 truncate"
                                title={channel.rules
                                  .map(({ name }) => name)
                                  .join(", ")}
                              >
                                {channel.rules.length}
                              </TableCell>
                            )}
                            <TableCell>
                              <AutoTransition
                                as="span"
                                className="inline-block"
                                transitionKey={channel.enabled ? "on" : "off"}
                                duration={0.2}
                                initial={false}
                              >
                                <Badge
                                  variant={
                                    channel.enabled ? "secondary" : "outline"
                                  }
                                >
                                  {channel.enabled
                                    ? copy.enabled
                                    : copy.disabled}
                                </Badge>
                              </AutoTransition>
                            </TableCell>
                            <TableCell className="whitespace-nowrap">
                              <AutoTransition
                                as="span"
                                className="inline-flex items-center gap-2"
                                transitionKey={
                                  channel.lastDelivery?.at ?? "none"
                                }
                                duration={0.2}
                                initial={false}
                              >
                                {channel.lastDelivery ? (
                                  <>
                                    <Badge
                                      variant={
                                        channel.lastDelivery.status ===
                                        "accepted"
                                          ? "secondary"
                                          : "outline"
                                      }
                                    >
                                      {
                                        copy.lastDelivery.statuses[
                                          channel.lastDelivery.status
                                        ]
                                      }
                                    </Badge>
                                    <span className="text-muted-foreground tabular-nums">
                                      {time.format(
                                        channel.lastDelivery.at * 1000,
                                      )}
                                    </span>
                                  </>
                                ) : (
                                  <span className="text-muted-foreground">
                                    {copy.lastDelivery.none}
                                  </span>
                                )}
                              </AutoTransition>
                            </TableCell>
                            <TableCell>
                              <div className="flex justify-end gap-2">
                                <TableActionButton
                                  label={`${copy.test}: ${channel.name}`}
                                  disabled={!enabled || Boolean(testingId)}
                                  transitionKey={
                                    testingId === channel.id
                                      ? "testing"
                                      : "test"
                                  }
                                  onClick={() => void test(channel)}
                                >
                                  {testingId === channel.id ? (
                                    <Spinner className="size-3.5" />
                                  ) : (
                                    <RiMailSendLine className="size-4" />
                                  )}
                                </TableActionButton>
                                <TableActionButton
                                  label={`${copy.edit}: ${channel.name}`}
                                  onClick={() => edit(channel)}
                                >
                                  <RiEditLine className="size-4" />
                                </TableActionButton>
                                <AlertDialog>
                                  <AlertDialogTrigger asChild>
                                    <TableActionButton
                                      label={`${copy.delete}: ${channel.name}`}
                                      tone="destructive"
                                      disabled={channel.rules.length > 0}
                                    >
                                      <RiDeleteBinLine className="size-4" />
                                    </TableActionButton>
                                  </AlertDialogTrigger>
                                  <AlertDialogContent>
                                    <AlertDialogHeader>
                                      <AlertDialogTitle icon={RiDeleteBinLine}>
                                        {copy.delete}
                                      </AlertDialogTitle>
                                      <AlertDialogDescription>
                                        {formatI18nTemplate(
                                          copy.deleteConfirm,
                                          {
                                            name: channel.name,
                                          },
                                        )}
                                      </AlertDialogDescription>
                                    </AlertDialogHeader>
                                    <AlertDialogFooter>
                                      <AlertDialogCancel>
                                        <RiCloseLine className="size-4" />
                                        <span>
                                          {messages.teamSelect.cancel}
                                        </span>
                                      </AlertDialogCancel>
                                      <AlertDialogAction
                                        variant="destructive"
                                        onClick={() => void remove(channel)}
                                      >
                                        <RiDeleteBinLine className="size-4" />
                                        <span>{copy.delete}</span>
                                      </AlertDialogAction>
                                    </AlertDialogFooter>
                                  </AlertDialogContent>
                                </AlertDialog>
                              </div>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}
                </AutoTransition>
              </AutoResizer>
            </CardContent>
            <ChannelDialog
              open={open}
              onOpenChange={setOpen}
              locale={locale}
              messages={messages}
              teamId={teamId}
              teams={teams}
              sites={sites}
              sitesReady={sitesReady}
              channel={editing}
              onSaved={async () => {
                await reload();
              }}
              onStale={reload}
            />
          </Card>
        )}
      </AutoTransition>
    </AutoResizer>
  );
}
