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

import { resolveLocale, SUPPORTED_LOCALES } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { permissionLabels, supported } from "@/lib/oauth/scopes";

import {
  demoGrantEditState,
  type GrantEditState,
  grantSelectionExpands,
} from "./grant-edit-state";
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

export type EditableGrant = GrantEditState & {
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
type EditResult = GrantEditState & {
  status: "ok" | "conflict" | "confirmation_required" | "invalid" | "not_found";
  revision?: number;
};
function demoTeamForSite(id: string) {
  return demoChoices.find((choice) => choice.id === id)?.teamId;
}

function permissionNames(keys: string[], locale: string) {
  const index = SUPPORTED_LOCALES.indexOf(resolveLocale(locale));
  return new Intl.ListFormat(locale).format(
    keys.flatMap((key) =>
      Object.hasOwn(permissionLabels, key)
        ? [permissionLabels[key as keyof typeof permissionLabels][index]]
        : [],
    ),
  );
}

function GrantEditSummary({
  info,
  locale,
  messages,
}: {
  info: EditableGrant;
  locale: string;
  messages: AppMessages;
}) {
  const t = messages.integrations;
  const pending = info.reauthorization;
  const needsApproval = pending && (pending.access || pending.scope.length > 0);
  const effective = info.effective;
  const pendingNames = permissionNames(pending?.scope ?? [], locale);
  return (
    <section className="space-y-2 border-t pt-4" aria-live="polite">
      <h3 className="text-sm font-medium">
        {needsApproval ? t.grantPendingTitle : t.grantConnection}
      </h3>
      <p className="text-muted-foreground">
        {needsApproval ? t.grantReconnect : t.grantInEffect}
      </p>
      {needsApproval && pendingNames ? (
        <p>
          <span className="font-medium">{t.grantPendingPermissions}</span>{" "}
          {pendingNames}
        </p>
      ) : null}
      {needsApproval && pending.access ? <p>{t.grantPendingAccess}</p> : null}
      {needsApproval && effective ? (
        <div className="space-y-1 text-muted-foreground">
          <p>
            <span className="font-medium">{t.grantCurrentPermissions}</span>{" "}
            {permissionNames(effective.scope.split(" "), locale) || t.grantNone}
          </p>
          <p>
            <span className="font-medium">{t.grantCurrentAccess}</span>{" "}
            {effective.access.mode === "all"
              ? t.grantAll
              : effective.access.ids.length === 0
                ? t.grantNone
                : (effective.access.mode === "sites"
                    ? t.grantSiteCount
                    : t.grantTeamCount
                  ).replace(
                    "{count}",
                    new Intl.NumberFormat(locale).format(
                      effective.access.ids.length,
                    ),
                  )}
          </p>
        </div>
      ) : null}
    </section>
  );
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
  demoDetail?: EditableGrant & { demoCeiling?: Selection };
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
  const info = demoDetail
    ? {
        ...demoDetail,
        ...demoGrantEditState(
          demoDetail.demoCeiling ?? demoDetail,
          demoDetail,
          demoTeamForSite,
        ),
      }
    : query.data;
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
    n ? new Date(n * 1000).toLocaleString(locale) : t.never;
  async function save(expand = false) {
    if (
      !info ||
      !value ||
      !edit ||
      !info.editable ||
      !selectionValid(value) ||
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
                    effective: result.effective,
                    reauthorization: result.reauthorization,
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
                {info.editable && (info.effective || info.reauthorization) ? (
                  <GrantEditSummary
                    info={info}
                    locale={locale}
                    messages={messages}
                  />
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
              !selectionValid(value)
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
                  ? t.grantExpand
                  : confirm === "client"
                    ? t.revokeAll
                    : t.revoke}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {confirm === "expand"
                  ? t.grantExpandHint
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
