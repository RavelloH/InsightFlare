import { useState } from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@insightflare/ui/alert-dialog";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { Button } from "@insightflare/ui/button";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@insightflare/ui/responsive-dialog";
import { Spinner } from "@insightflare/ui/spinner";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useReducedMotion } from "motion/react";
import { toast } from "sonner";

import { intlLocale } from "@/lib/dashboard/format";
import { isValidLocale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { supported } from "@/lib/oauth/scopes";

import { grantSelectionExpands } from "./grant-edit-state";
import {
  type ChoiceLoader,
  demoChoices,
  demoTeams,
  fetchChoices,
  GrantSelectionEditor,
  loadDemoChoices,
  type Selection,
  selectionValid,
} from "./grant-selection-editor";
import { getMcpClientIcon } from "./mcp-connection";

export type EditableGrant = {
  authorizationModel: "legacy" | "dynamic";
  id: string;
  name: string;
  host: string;
  resource: string;
  clientType?: string;
  scope: string;
  access: Selection["access"];
  revision: number;
  editable: boolean;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number;
  allowedScopes: string[];
  systemAdmin: boolean;
};
type EditResult = {
  status: "ok" | "conflict" | "confirmation_required" | "invalid" | "not_found";
  revision?: number;
};
function demoTeamForSite(id: string) {
  return demoChoices.find((choice) => choice.id === id)?.teamId;
}

export function UserGrantDialog({
  open,
  id,
  name,
  clientType,
  locale,
  messages,
  demoDetail,
  onDemoSave,
  onSaved,
  onRevoke,
  close,
}: {
  open: boolean;
  id: string;
  name: string;
  clientType?: string;
  locale: string;
  messages: AppMessages;
  demoDetail?: EditableGrant;
  onDemoSave?: (value: Selection, revision: number) => void;
  onSaved: () => void;
  onRevoke: (all: boolean) => Promise<void>;
  close: () => void;
}) {
  const t = messages.integrations;
  const reducedMotion = useReducedMotion();
  const endpoint = "/oauth/grant?id=" + encodeURIComponent(id);
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["oauth-grant-detail", id],
    enabled: open && !demoDetail,
    retry: false,
    queryFn: async ({ signal }) => {
      const res = await fetch(endpoint, { signal, cache: "no-store" });
      if (!res.ok) throw Error("detail");
      return (await res.json()) as EditableGrant;
    },
  });
  const info = demoDetail ?? query.data;
  const [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState<{
    value: Selection;
    revision: number;
  } | null>(null);
  const draft = edit?.value ?? null;
  const stale = !!edit && !!info && edit.revision !== info.revision;
  function setDraft(value: Selection | null) {
    setEdit((previous) =>
      value && info
        ? { value, revision: previous?.revision ?? info.revision }
        : null,
    );
  }
  const [confirm, setConfirm] = useState<"expand" | "revoke" | "client" | null>(
    null,
  );
  const current = info ? { scope: info.scope, access: info.access } : null;
  const value = draft ?? current;
  const changed = !!(
    draft &&
    current &&
    (draft.scope !== current.scope ||
      draft.access.mode !== current.access.mode ||
      JSON.stringify([...draft.access.ids].sort()) !==
        JSON.stringify([...current.access.ids].sort()))
  );
  const date = (n: number | null) =>
    n
      ? new Date(n * 1000).toLocaleString(
          isValidLocale(locale) ? intlLocale(locale) : locale,
        )
      : t.never;
  async function save(expand = false) {
    if (
      !info ||
      !value ||
      !edit ||
      !info.editable ||
      !selectionValid(value, true) ||
      busy
    )
      return;
    if (stale) {
      toast.error(t.grantConflict);
      setConfirm(null);
      setDraft(null);
      return;
    }
    setBusy(true);
    try {
      let result: EditResult;
      if (demoDetail) {
        if (
          current &&
          grantSelectionExpands(current, value, demoTeamForSite) &&
          !expand
        )
          result = { status: "confirmation_required" };
        else {
          onDemoSave?.(value, info.revision + 1);
          result = { status: "ok" };
        }
      } else {
        const response = await fetch("/oauth/grant", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id,
            revision: edit.revision,
            ...value,
            confirmExpansion: expand,
          }),
        });
        result = (await response.json()) as EditResult;
      }
      if (result.status === "confirmation_required") {
        setConfirm("expand");
        return;
      }
      if (result.status === "conflict") {
        toast.error(t.grantConflict);
        setDraft(null);
        await query.refetch();
        setConfirm(null);
        return;
      }
      if (result.status !== "ok") throw Error("save");
      setDraft(null);
      setConfirm(null);
      if (!demoDetail) {
        const revision = result.revision;
        if (revision != null) {
          queryClient.setQueryData<EditableGrant>(
            ["oauth-grant-detail", id],
            (previous) =>
              previous && previous.revision > revision
                ? previous
                : {
                    ...info,
                    ...value,
                    revision,
                    authorizationModel: "dynamic",
                  },
          );
        }
        await query.refetch();
      }
      onSaved();
      toast.success(t.updated);
    } catch {
      toast.error(t.failed);
    } finally {
      setBusy(false);
    }
  }
  async function revoke() {
    setBusy(true);
    try {
      await onRevoke(confirm === "client");
      setConfirm(null);
      close();
    } catch {
      toast.error(t.failed);
    } finally {
      setBusy(false);
    }
  }
  const choices: ChoiceLoader = demoDetail
    ? loadDemoChoices
    : (...args) => fetchChoices(endpoint, ...args);
  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(v) => {
        if (!v && !busy && !confirm) close();
      }}
    >
      <ResponsiveDialogContent desktopClassName="max-w-xl">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle
            icon={getMcpClientIcon(info?.clientType ?? clientType)}
            className="break-words"
          >
            <bdi>{name}</bdi>
          </ResponsiveDialogTitle>
          <ResponsiveDialogDescription>{t.details}</ResponsiveDialogDescription>
        </ResponsiveDialogHeader>
        <ResponsiveDialogBody>
          <AutoResizer initial={false} duration={reducedMotion ? 0 : 0.24}>
            {info && value ? (
              <div className="space-y-5 text-xs">
                <section className="space-y-3">
                  <h3 className="text-sm font-medium">{t.grantInfo}</h3>
                  <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
                    {[
                      [t.app, info.name],
                      [t.callback, info.host],
                      ["URL", info.resource],
                      [t.created, date(info.createdAt)],
                      [t.used, date(info.lastUsedAt)],
                      [t.expires, date(info.expiresAt)],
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
                  key={info.revision}
                  value={value}
                  onChange={setDraft}
                  messages={messages}
                  locale={locale}
                  allowedScopes={info.allowedScopes ?? supported}
                  systemAdmin={info.systemAdmin}
                  disabled={busy || !info.editable || stale}
                  loadChoices={choices}
                  queryId={(demoDetail ? "demo-" : "") + id}
                  initialChoices={
                    demoDetail ? [...demoChoices, ...demoTeams] : []
                  }
                />
                {stale ? (
                  <p role="alert" className="text-destructive">
                    {t.grantConflict}
                  </p>
                ) : null}
                {info.editable ? (
                  <p className="text-muted-foreground" role="status">
                    {info.authorizationModel === "legacy"
                      ? t.grantLegacyHint
                      : t.grantInEffect}
                  </p>
                ) : null}
                {info.editable ? (
                  <div className="flex flex-wrap gap-2 border-t pt-4">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => setConfirm("client")}
                    >
                      {t.revokeAll}
                    </Button>
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={busy}
                      onClick={() => setConfirm("revoke")}
                    >
                      {t.revoke}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : query.isError ? (
              <Button variant="outline" onClick={() => void query.refetch()}>
                {t.retry}
              </Button>
            ) : (
              <div className="flex justify-center py-6">
                <Spinner />
              </div>
            )}
          </AutoResizer>
        </ResponsiveDialogBody>
        <ResponsiveDialogFooter>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => (draft ? setDraft(null) : close())}
          >
            {t.cancel}
          </Button>
          <Button
            disabled={
              busy ||
              !info?.editable ||
              !value ||
              !changed ||
              stale ||
              !selectionValid(value, true)
            }
            onClick={() => void save()}
          >
            {busy ? <Spinner /> : null}
            {t.grantSave}
          </Button>
        </ResponsiveDialogFooter>
        <AlertDialog
          open={!!confirm}
          onOpenChange={(v) => {
            if (!v && !busy) setConfirm(null);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {confirm === "expand"
                  ? info?.authorizationModel === "legacy"
                    ? t.grantLegacyTitle
                    : t.grantExpand
                  : confirm === "client"
                    ? t.revokeAll
                    : t.revoke}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {confirm === "expand"
                  ? info?.authorizationModel === "legacy"
                    ? t.grantLegacyHint
                    : t.grantExpandHint
                  : confirm === "client"
                    ? t.allImpact
                    : t.confirm}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>{t.cancel}</AlertDialogCancel>
              <Button
                disabled={busy}
                variant={confirm === "expand" ? "default" : "destructive"}
                onClick={() =>
                  void (confirm === "expand" ? save(true) : revoke())
                }
              >
                {busy ? <Spinner /> : null}
                {confirm === "expand" ? t.grantSave : t.revoke}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}
