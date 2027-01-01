import { useState } from "react";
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
import { Spinner } from "@insightflare/ui/spinner";
import { Switch } from "@insightflare/ui/switch";
import {
  RiChatAiLine,
  RiCloseLine,
  RiDeleteBinLine,
  RiSave3Line,
} from "@remixicon/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { Fitting } from "@/components/dashboard/common/fitting";
import {
  Reveal,
  Row,
} from "@/components/dashboard/custom-dashboards/canvas-editor-motion";
import { chatProviderQueryOptions } from "@/lib/ai/admin-queries";
import {
  chatBackgroundDailyLimit,
  type ChatProviderResult,
  type ChatProviderUpdate,
  chatUserDailyLimit,
  isChatTokenLimit,
  type PublicChatProvider,
} from "@/lib/ai/chat-provider";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

interface Draft {
  enabled: boolean;
  shareDetails: boolean;
  assist: boolean;
  /** Empty for the default share. */
  backgroundDailyLimit: string;
  baseUrl: string;
  model: string;
  /** Empty unless a new key was typed. The saved one is never sent back. */
  apiKey: string;
  dailyLimit: string;
  /** Empty for the default share. */
  userDailyLimit: string;
}

function draftOf(provider: PublicChatProvider | null): Draft {
  return {
    enabled: provider?.enabled ?? true,
    shareDetails: provider?.shareDetails ?? false,
    assist: provider?.assist ?? false,
    backgroundDailyLimit: String(provider?.backgroundDailyLimit ?? ""),
    baseUrl: provider?.baseUrl ?? "",
    model: provider?.model ?? "",
    apiKey: "",
    dailyLimit: provider ? String(provider.dailyLimit) : "",
    userDailyLimit: String(provider?.userDailyLimit ?? ""),
  };
}

function limitOf(value: string): number | null {
  const parsed = value.trim() === "" ? Number.NaN : Number(value);
  return isChatTokenLimit(parsed) ? parsed : null;
}

export function AiChatProviderSettingsClient({
  messages,
  userId,
}: {
  messages: AppMessages;
  userId: string;
}) {
  const t = messages.systemSettings.aiChat;
  const queryClient = useQueryClient();
  const options = chatProviderQueryOptions(userId);
  const { queryKey } = options;
  const query = useQuery(options);
  const state = query.data?.state;
  const provider = state?.provider ?? null;
  // Only edited fields are kept, so the others follow the saved settings.
  const [edits, setEdits] = useState<Partial<Draft>>({});
  const [failure, setFailure] = useState<ChatProviderResult["failure"]>(null);
  const [busy, setBusy] = useState<"save" | "delete" | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const saved = draftOf(provider);
  const draft = { ...saved, ...edits, apiKey: edits.apiKey ?? "" };
  const edit = (change: Partial<Draft>) =>
    setEdits((current) => ({ ...current, ...change }));

  const dailyLimit = limitOf(draft.dailyLimit);
  const userDailyLimit = limitOf(draft.userDailyLimit);
  const userLimitValid =
    draft.userDailyLimit.trim() === "" || userDailyLimit !== null;
  const backgroundDailyLimit = limitOf(draft.backgroundDailyLimit);
  const backgroundLimitValid =
    draft.backgroundDailyLimit.trim() === "" || backgroundDailyLimit !== null;
  const differs = (key: keyof Draft) => draft[key] !== saved[key];
  const changed = (Object.keys(edits) as Array<keyof Draft>).some(differs);
  // These are tried before they are saved, which takes a few seconds.
  const reconnects =
    !provider ||
    differs("baseUrl") ||
    differs("model") ||
    differs("apiKey") ||
    (draft.assist && differs("assist"));
  const valid =
    dailyLimit !== null &&
    userLimitValid &&
    backgroundLimitValid &&
    Boolean(draft.baseUrl.trim() && draft.model.trim()) &&
    Boolean(provider || draft.apiKey.trim());
  const showSavedKey = Boolean(provider) && edits.apiKey === undefined;

  // What the dashboard offers follows the saved settings.
  const refreshFeatures = () => {
    for (const key of ["ai-chart-status", "ai-rule-status"])
      void queryClient.invalidateQueries({ queryKey: ["dashboard", key] });
  };

  // A limit typed into the hidden field is dropped with it.
  const setAssist = (assist: boolean) =>
    setEdits(({ backgroundDailyLimit: _, ...rest }) => ({ ...rest, assist }));

  async function save() {
    if (busy || !valid || !changed || dailyLimit === null) return;
    setBusy("save");
    setFailure(null);
    try {
      const body: ChatProviderUpdate = {
        ...(differs("enabled") ? { enabled: draft.enabled } : {}),
        ...(differs("shareDetails")
          ? { shareDetails: draft.shareDetails }
          : {}),
        ...(differs("assist") ? { assist: draft.assist } : {}),
        ...(differs("backgroundDailyLimit") ? { backgroundDailyLimit } : {}),
        ...(differs("baseUrl") ? { baseUrl: draft.baseUrl.trim() } : {}),
        ...(differs("model") ? { model: draft.model.trim() } : {}),
        ...(differs("apiKey") ? { apiKey: draft.apiKey.trim() } : {}),
        ...(differs("dailyLimit") ? { dailyLimit } : {}),
        ...(differs("userDailyLimit") ? { userDailyLimit } : {}),
      };
      const result = await requestAdminService<ChatProviderResult>(
        "ai-chat-provider",
        { method: "PATCH", body },
      );
      // A read that began before would bring back the old settings.
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, result);
      setFailure(result.failure);
      // The test used some.
      void queryClient.invalidateQueries({
        queryKey: ["dashboard", "ai-usage", userId],
      });
      if (result.failure) {
        // A failed test returns what was saved before it began. Fields that were
        // set back follow the settings again.
        setEdits((current) =>
          Object.fromEntries(
            Object.entries(current).filter(([key]) =>
              differs(key as keyof Draft),
            ),
          ),
        );
        void queryClient.invalidateQueries({ queryKey });
        return;
      }
      setEdits({});
      refreshFeatures();
      toast.success(t.saved);
    } catch {
      toast.error(t.saveFailed);
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (busy) return;
    setBusy("delete");
    try {
      const result = await requestAdminService<ChatProviderResult>(
        "ai-chat-provider",
        { method: "DELETE" },
      );
      // A read that began before would bring back the old settings.
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, result);
      setEdits({});
      setFailure(null);
      setDeleteOpen(false);
      refreshFeatures();
      toast.success(t.deleted);
    } catch {
      toast.error(t.deleteFailed);
    } finally {
      setBusy(null);
    }
  }

  const view = state ? "ready" : query.isError ? "error" : "loading";
  const unreported = provider !== null && !provider.reportsUsage;
  const saveLabel = reconnects
    ? busy === "save"
      ? t.testing
      : t.testAndSave
    : busy === "save"
      ? messages.systemSettings.saving
      : messages.systemSettings.save;
  const locked = busy !== null || !state?.bindingAvailable;
  return (
    <Card id="ai-chat-provider-settings">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <RiChatAiLine className="size-4" />
          {t.title}
        </CardTitle>
        <CardDescription>{t.description}</CardDescription>
      </CardHeader>
      <CardContent>
        <AutoResizer initial={false}>
          <AutoTransition initial={false} transitionKey={view} duration={0.2}>
            {state ? (
              <div className="space-y-5">
                {state.bindingAvailable ? null : (
                  <p
                    role="status"
                    className="border border-dashed p-3 text-xs text-muted-foreground"
                  >
                    {t.bindingMissing}
                  </p>
                )}
                <div className="flex items-center justify-between gap-3">
                  <div className="space-y-1">
                    <Label htmlFor="ai-chat-enabled">{t.enabled}</Label>
                    <p className="text-xs text-muted-foreground">{t.privacy}</p>
                  </div>
                  <Switch
                    id="ai-chat-enabled"
                    checked={draft.enabled}
                    disabled={locked}
                    onCheckedChange={(enabled) => edit({ enabled })}
                  />
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="ai-chat-base-url">{t.baseUrl}</Label>
                    <Input
                      id="ai-chat-base-url"
                      type="url"
                      placeholder="https://api.example.com/v1"
                      disabled={locked}
                      value={draft.baseUrl}
                      onChange={(event) =>
                        edit({ baseUrl: event.target.value })
                      }
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="ai-chat-model">{t.model}</Label>
                    <Input
                      id="ai-chat-model"
                      autoComplete="off"
                      spellCheck={false}
                      disabled={locked}
                      value={draft.model}
                      onChange={(event) => edit({ model: event.target.value })}
                    />
                  </div>
                  <div className="space-y-2 sm:col-span-2">
                    <Label htmlFor="ai-chat-api-key">{t.apiKey}</Label>
                    <Input
                      id="ai-chat-api-key"
                      type={showSavedKey ? "text" : "password"}
                      autoComplete="new-password"
                      disabled={locked}
                      value={
                        showSavedKey
                          ? (provider?.apiKeyHint ?? "")
                          : draft.apiKey
                      }
                      onFocus={() => {
                        if (showSavedKey) edit({ apiKey: "" });
                      }}
                      onBlur={() => {
                        if (!draft.apiKey.trim()) edit({ apiKey: undefined });
                      }}
                      onChange={(event) => edit({ apiKey: event.target.value })}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="ai-chat-daily-limit">{t.dailyLimit}</Label>
                    <Input
                      id="ai-chat-daily-limit"
                      type="number"
                      min={1}
                      step={1}
                      disabled={locked}
                      aria-invalid={
                        draft.dailyLimit !== "" && dailyLimit === null
                      }
                      value={draft.dailyLimit}
                      onChange={(event) =>
                        edit({ dailyLimit: event.target.value })
                      }
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="ai-chat-user-limit">
                      {t.userDailyLimit}
                    </Label>
                    <Input
                      id="ai-chat-user-limit"
                      type="number"
                      min={1}
                      step={1}
                      disabled={locked}
                      aria-invalid={!userLimitValid}
                      placeholder={
                        dailyLimit === null
                          ? undefined
                          : String(
                              chatUserDailyLimit({
                                dailyLimit,
                                userDailyLimit: null,
                              }),
                            )
                      }
                      value={draft.userDailyLimit}
                      onChange={(event) =>
                        edit({ userDailyLimit: event.target.value })
                      }
                    />
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">{t.limitHint}</p>
                <div className="flex items-center justify-between gap-3">
                  <div className="space-y-1">
                    <Label htmlFor="ai-chat-share-details">
                      {t.shareDetails}
                    </Label>
                    <p className="text-xs text-muted-foreground">
                      {t.shareDetailsHint}
                    </p>
                  </div>
                  <Switch
                    id="ai-chat-share-details"
                    checked={draft.shareDetails}
                    disabled={locked}
                    onCheckedChange={(shareDetails) => edit({ shareDetails })}
                  />
                </div>
                <div className="flex items-center justify-between gap-3">
                  <div className="space-y-1">
                    <Label htmlFor="ai-chat-assist">{t.assist}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t.assistHint}
                    </p>
                  </div>
                  <Switch
                    id="ai-chat-assist"
                    checked={draft.assist}
                    disabled={locked}
                    onCheckedChange={setAssist}
                  />
                </div>
                <Reveal
                  id={String(draft.assist)}
                  empty={!draft.assist}
                  pull="-mt-5"
                >
                  {draft.assist ? (
                    <div className="space-y-2 py-1">
                      <Label htmlFor="ai-chat-background-limit">
                        {t.backgroundDailyLimit}
                      </Label>
                      <Input
                        id="ai-chat-background-limit"
                        type="number"
                        min={1}
                        step={1}
                        disabled={locked}
                        aria-invalid={!backgroundLimitValid}
                        placeholder={
                          dailyLimit === null
                            ? undefined
                            : String(
                                chatBackgroundDailyLimit({
                                  dailyLimit,
                                  backgroundDailyLimit: null,
                                }),
                              )
                        }
                        value={draft.backgroundDailyLimit}
                        onChange={(event) =>
                          edit({ backgroundDailyLimit: event.target.value })
                        }
                      />
                      <p className="text-xs text-muted-foreground">
                        {t.backgroundDailyLimitHint}
                      </p>
                    </div>
                  ) : null}
                </Reveal>
                <Reveal
                  id={String(unreported)}
                  empty={!unreported}
                  pull="-mt-5"
                >
                  {unreported ? (
                    <p role="status" className="text-xs text-warning-text">
                      {t.usageNotReported}
                    </p>
                  ) : null}
                </Reveal>
                <Reveal
                  id={failure ? `${failure.reason}:${failure.detail}` : ""}
                  empty={!failure}
                  pull="-mt-5"
                >
                  {failure ? (
                    <div role="alert" className="space-y-1 text-xs">
                      <p className="text-danger-text">
                        {t.failures[failure.reason]}
                      </p>
                      {failure.detail ? (
                        <p className="break-words text-muted-foreground">
                          {formatI18nTemplate(t.failureDetail, {
                            detail: failure.detail,
                          })}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </Reveal>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    className="gap-2"
                    disabled={locked || !valid || !changed}
                    onClick={() => void save()}
                  >
                    {busy === "save" ? <Spinner /> : <RiSave3Line />}
                    <Fitting id={saveLabel}>{saveLabel}</Fitting>
                  </Button>
                  {provider ? (
                    <Row id="delete">
                      <AlertDialog
                        open={deleteOpen}
                        onOpenChange={(open) => {
                          if (!busy) setDeleteOpen(open);
                        }}
                      >
                        <AlertDialogTrigger asChild>
                          <Button
                            type="button"
                            variant="destructive"
                            className="gap-2"
                            disabled={busy !== null}
                          >
                            <RiDeleteBinLine />
                            {messages.systemSettings.delete}
                          </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent size="sm">
                          <AlertDialogHeader>
                            <AlertDialogTitle icon={RiDeleteBinLine}>
                              {t.title}
                            </AlertDialogTitle>
                            <AlertDialogDescription>
                              {provider.assist
                                ? t.deleteConfirmAssist
                                : t.deleteConfirm}
                            </AlertDialogDescription>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel disabled={busy !== null}>
                              <RiCloseLine className="size-4" />
                              <span>{messages.systemSettings.cancel}</span>
                            </AlertDialogCancel>
                            <AlertDialogAction
                              variant="destructive"
                              disabled={busy !== null}
                              onClick={(event) => {
                                event.preventDefault();
                                void remove();
                              }}
                            >
                              {busy === "delete" ? (
                                <Spinner />
                              ) : (
                                <RiDeleteBinLine className="size-4" />
                              )}
                              {busy === "delete"
                                ? messages.systemSettings.deleting
                                : messages.systemSettings.delete}
                            </AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                    </Row>
                  ) : null}
                </div>
              </div>
            ) : view === "error" ? (
              <div
                role="alert"
                className="flex h-28 flex-col items-center justify-center gap-2 text-sm text-muted-foreground"
              >
                {t.loadFailed}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void query.refetch()}
                >
                  {messages.notificationCenter.refresh}
                </Button>
              </div>
            ) : (
              <div className="flex h-28 items-center justify-center">
                <Spinner
                  className="size-6"
                  aria-label={messages.common.loading}
                />
              </div>
            )}
          </AutoTransition>
        </AutoResizer>
      </CardContent>
    </Card>
  );
}
