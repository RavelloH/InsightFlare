import { type SetStateAction, useEffect, useMemo, useState } from "react";
import { SiteScopeSelector } from "@insightflare/product-ui/site-scope-selector";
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
  CardContent,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { Checkbox } from "@insightflare/ui/checkbox";
import { Field, FieldDescription, FieldLabel } from "@insightflare/ui/field";
import { Input } from "@insightflare/ui/input";
import { PageHeading } from "@insightflare/ui/page-heading";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@insightflare/ui/responsive-dialog";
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
import { TableActionButton } from "@insightflare/ui/table-action-button";
import {
  RiAddLine,
  RiCloseLine,
  RiDeleteBinLine,
  RiFileCopyLine,
  RiKey2Line,
  RiRefreshLine,
} from "@remixicon/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import {
  ResourceEmptyPreview,
  ResourceEmptyState,
} from "@/components/dashboard/common/resource-empty-state";
import { intlLocale } from "@/lib/dashboard/format";
import {
  type ApiKeysInitialData,
  managementQueryOptions,
} from "@/lib/dashboard/management-data";
import { onboardingPreview } from "@/lib/dashboard/onboarding-preview";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type {
  ApiKeyData,
  ApiKeyScope,
} from "@/lib/dashboard-api/contract/types/index";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import Link from "@/lib/router";
interface ApiKeysClientProps {
  locale: Locale;
  messages: AppMessages;
  userId: string;
  teamId: string;
  sites: Array<{ id: string; name: string; domain: string }>;
  initialData?: ApiKeysInitialData | null;
  deferredData?: Promise<ApiKeysInitialData | null> | null;
}
interface ApiKeyCreateResponse {
  key: ApiKeyData;
  secret: string;
}
type ExpirationChoice = "30" | "90" | "180" | "365" | "never";
interface ScopeGroup {
  key: string;
  label: string;
  scopes: ApiKeyScope[];
}
function scopeLabel(
  copy: AppMessages["teamManagement"]["apiKeys"],
  scope: ApiKeyScope,
) {
  if (scope === "analytics:read") return copy.scopes.analyticsRead;
  if (scope === "analysis:read") return copy.scopes.analysisRead;
  if (scope === "analysis:write") return copy.scopes.analysisWrite;
  if (scope === "site:read") return copy.scopes.siteRead;
  if (scope === "site:write") return copy.scopes.siteWrite;
  if (scope === "site_config:read") return copy.scopes.siteConfigRead;
  if (scope === "site_config:write") return copy.scopes.siteConfigWrite;
  if (scope === "events:write") return copy.scopes.eventsWrite;
  return copy.scopes.eventsSystemWrite;
}
function scopeDescription(
  copy: AppMessages["teamManagement"]["apiKeys"],
  scope: ApiKeyScope,
) {
  if (scope === "analytics:read") return copy.scopeDescriptions.analyticsRead;
  if (scope === "analysis:read") return copy.scopeDescriptions.analysisRead;
  if (scope === "analysis:write") return copy.scopeDescriptions.analysisWrite;
  if (scope === "site:read") return copy.scopeDescriptions.siteRead;
  if (scope === "site:write") return copy.scopeDescriptions.siteWrite;
  if (scope === "site_config:read")
    return copy.scopeDescriptions.siteConfigRead;
  if (scope === "site_config:write")
    return copy.scopeDescriptions.siteConfigWrite;
  if (scope === "events:write") return copy.scopeDescriptions.eventsWrite;
  return copy.scopeDescriptions.eventsSystemWrite;
}
function getScopeGroups(
  copy: AppMessages["teamManagement"]["apiKeys"],
): ScopeGroup[] {
  return [
    {
      key: "analytics",
      label: copy.scopeGroups.analytics,
      scopes: ["analytics:read"],
    },
    {
      key: "analysis",
      label: copy.scopeGroups.analysis,
      scopes: ["analysis:read", "analysis:write"],
    },
    {
      key: "site",
      label: copy.scopeGroups.site,
      scopes: ["site:read", "site:write"],
    },
    {
      key: "siteConfig",
      label: copy.scopeGroups.siteConfig,
      scopes: ["site_config:read", "site_config:write"],
    },
    {
      key: "events",
      label: copy.scopeGroups.events,
      scopes: ["events:write", "events:system:write"],
    },
  ];
}
function dateTime(locale: Locale, value: number | null): string {
  if (!value) return "";
  return new Intl.DateTimeFormat(intlLocale(locale), {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value * 1000));
}
export function apiKeysQueryOptions(
  userId: string,
  teamId: string,
  deferred?: Promise<ApiKeysInitialData | null> | null,
  retainInFlight = false,
) {
  return managementQueryOptions(
    ["dashboard", "api-keys", teamId, userId],
    (signal) =>
      requestAdminService<ApiKeyData[]>("api-keys", {
        params: { teamId },
        signal,
      }),
    (snapshot: ApiKeysInitialData) => snapshot.keys,
    deferred,
    retainInFlight,
  );
}
export function ApiKeysClient(props: ApiKeysClientProps) {
  const copy = props.messages.teamManagement.apiKeys;
  if (onboardingPreview("resources"))
    return (
      <ResourceEmptyPreview
        pageTitle={copy.title}
        pageDescription={copy.subtitle}
        title={copy.empty}
        description={copy.subtitle}
        icon={<RiKey2Line className="size-6" />}
        actionLabel={copy.create}
        previewLabel={props.messages.onboarding.preview}
      />
    );
  return <ApiKeysClientContent {...props} />;
}
function ApiKeysClientContent({
  locale,
  messages,
  userId,
  teamId,
  sites,
  initialData = null,
  deferredData,
}: ApiKeysClientProps) {
  const copy = messages.teamManagement.apiKeys;
  const cancelLabel = messages.teamSelect.cancel;
  const queryClient = useQueryClient();
  const keysQueryKey = ["dashboard", "api-keys", teamId, userId] as const;
  const keysQuery = useQuery({
    ...apiKeysQueryOptions(userId, teamId, deferredData),
    initialData: initialData?.keys,
    initialDataUpdatedAt: initialData?.fetchedAt,
    enabled: typeof window !== "undefined",
  });
  const keys = keysQuery.data ?? [];
  const loading = keysQuery.isPending;
  const setKeys = (updater: SetStateAction<ApiKeyData[]>) => {
    queryClient.setQueryData<ApiKeyData[]>(keysQueryKey, (current = []) =>
      typeof updater === "function" ? updater(current) : updater,
    );
  };
  const [createOpen, setCreateOpen] = useState(false);
  const [secretOpen, setSecretOpen] = useState(false);
  const [revealedSecret, setRevealedSecret] = useState("");
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<ApiKeyScope[]>([
    "analytics:read",
    "site:read",
  ]);
  const [siteIds, setSiteIds] = useState<string[]>([]);
  const [expiration, setExpiration] = useState<ExpirationChoice>("180");
  const [submitting, setSubmitting] = useState(false);
  const [busyKeyId, setBusyKeyId] = useState("");

  const siteNameById = useMemo(
    () => new Map(sites.map((site) => [site.id, site.name])),
    [sites],
  );

  useEffect(() => {
    if (keysQuery.isError) toast.error(copy.loadFailed);
  }, [copy.loadFailed, keysQuery.errorUpdatedAt, keysQuery.isError]);

  function toggleScope(scope: ApiKeyScope) {
    setScopes((current) =>
      current.includes(scope)
        ? current.filter((item) => item !== scope)
        : [...current, scope],
    );
  }

  async function createKey() {
    if (loading || keysQuery.isError) return;
    if (name.trim().length < 2 || scopes.length === 0) {
      toast.error(copy.invalidInput);
      return;
    }
    setSubmitting(true);
    try {
      const created = await requestAdminService<ApiKeyCreateResponse>(
        "api-keys",
        {
          method: "POST",
          body: {
            teamId,
            name,
            scopes,
            siteIds,
            expiresInDays:
              expiration === "never" ? "never" : Number(expiration),
          },
        },
      );
      setKeys((current) => [created.key, ...current]);
      setRevealedSecret(created.secret);
      setSecretOpen(true);
      setCreateOpen(false);
      setName("");
      setScopes(["analytics:read", "site:read"]);
      setSiteIds([]);
      setExpiration("180");
    } catch {
      toast.error(copy.createFailed);
    } finally {
      setSubmitting(false);
    }
  }

  async function revokeKey(keyId: string) {
    setBusyKeyId(keyId);
    try {
      const revoked = await requestAdminService<ApiKeyData | null>("api-keys", {
        method: "PATCH",
        body: { teamId, keyId, intent: "revoke" },
      });
      if (revoked) {
        setKeys((current) =>
          current.map((key) => (key.id === revoked.id ? revoked : key)),
        );
      }
    } catch {
      toast.error(copy.revokeFailed);
    } finally {
      setBusyKeyId("");
    }
  }

  async function rotateKey(keyId: string) {
    setBusyKeyId(keyId);
    try {
      const rotated = await requestAdminService<ApiKeyCreateResponse>(
        "api-keys",
        {
          method: "PATCH",
          body: { teamId, keyId, intent: "rotate" },
        },
      );
      setKeys((current) => [
        rotated.key,
        ...current.map((key) =>
          key.id === keyId
            ? {
                ...key,
                status: "revoked" as const,
                revokedAt: Math.floor(Date.now() / 1000),
              }
            : key,
        ),
      ]);
      setRevealedSecret(rotated.secret);
      setSecretOpen(true);
    } catch {
      toast.error(copy.rotateFailed);
    } finally {
      setBusyKeyId("");
    }
  }

  async function copySecret() {
    await navigator.clipboard.writeText(revealedSecret);
    toast.success(copy.copied);
  }

  function siteScopeLabel(key: ApiKeyData): string {
    if (key.siteIds.length === 0) return copy.allSites;
    return key.siteIds
      .map((siteId) => siteNameById.get(siteId) || siteId)
      .join(", ");
  }

  return (
    <div className="space-y-4">
      <PageHeading
        title={copy.title}
        subtitle={copy.subtitle}
        actions={
          <Button
            type="button"
            onClick={() => setCreateOpen(true)}
            disabled={loading || keysQuery.isError}
          >
            <RiAddLine data-icon="inline-start" />
            <span>{copy.create}</span>
          </Button>
        }
      />
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <RiKey2Line className="size-4" />
            {copy.title}
          </CardTitle>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {copy.mcpHint}{" "}
            <Link
              href={`/${locale}/app/integrations`}
              className="text-foreground underline underline-offset-4"
            >
              {copy.mcpLink}
            </Link>
          </p>
        </CardHeader>
        <CardContent>
          <AutoResizer initial={false}>
            <AutoTransition
              transitionKey={
                loading
                  ? "loading"
                  : keysQuery.isError && !keys.length
                    ? "error"
                    : keys.length === 0
                      ? "empty"
                      : "data"
              }
              initial={false}
              duration={0.15}
              type="fade"
              presenceMode="wait"
            >
              {loading ? (
                <div
                  key="loading"
                  className="flex h-32 items-center justify-center text-sm text-muted-foreground"
                >
                  <span className="inline-flex items-center gap-2">
                    <Spinner className="size-4" />
                    {copy.loading}
                  </span>
                </div>
              ) : keysQuery.isError && !keys.length ? (
                <div className="flex h-32 items-center justify-center gap-2 text-sm text-muted-foreground">
                  <span>{copy.loadFailed}</span>
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={copy.loadFailed}
                    onClick={() => void keysQuery.refetch()}
                  >
                    <RiRefreshLine className="size-4" />
                  </Button>
                </div>
              ) : keys.length === 0 ? (
                <ResourceEmptyState
                  key="empty"
                  embedded
                  title={copy.empty}
                  description={copy.subtitle}
                  icon={<RiKey2Line className="size-6" />}
                  actionLabel={copy.create}
                  onCreate={() => setCreateOpen(true)}
                />
              ) : (
                <Table key="data">
                  <TableHeader>
                    <TableRow>
                      <TableHead>{copy.columns.name}</TableHead>
                      <TableHead>{copy.columns.scopes}</TableHead>
                      <TableHead>{copy.columns.sites}</TableHead>
                      <TableHead>{copy.columns.expires}</TableHead>
                      <TableHead>{copy.columns.lastUsed}</TableHead>
                      <TableHead>{copy.columns.status}</TableHead>
                      <TableHead className="text-right">
                        {copy.columns.action}
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {keys.map((key) => (
                      <TableRow key={key.id}>
                        <TableCell>
                          <div className="font-medium">{key.name}</div>
                          <div className="font-mono text-muted-foreground">
                            {key.prefix}
                          </div>
                        </TableCell>
                        <TableCell className="max-w-72 whitespace-normal">
                          <div className="flex flex-wrap gap-1">
                            {key.scopes.map((scope) => (
                              <Badge key={scope} variant="outline">
                                {scopeLabel(copy, scope)}
                              </Badge>
                            ))}
                          </div>
                        </TableCell>
                        <TableCell className="max-w-56 truncate">
                          {siteScopeLabel(key)}
                        </TableCell>
                        <TableCell>
                          {key.expiresAt
                            ? dateTime(locale, key.expiresAt)
                            : copy.neverExpires}
                        </TableCell>
                        <TableCell>
                          {key.lastUsedAt
                            ? dateTime(locale, key.lastUsedAt)
                            : copy.notUsed}
                        </TableCell>
                        <TableCell>
                          <Badge
                            variant={
                              key.status === "active" ? "secondary" : "outline"
                            }
                          >
                            {copy.status[key.status]}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          <div className="flex justify-end gap-2">
                            <AlertDialog>
                              <AlertDialogTrigger asChild>
                                <TableActionButton
                                  label={`${copy.rotate}: ${key.name}`}
                                  tone="destructive"
                                  disabled={
                                    key.status !== "active" ||
                                    busyKeyId === key.id
                                  }
                                  transitionKey={
                                    busyKeyId === key.id ? "rotating" : "rotate"
                                  }
                                >
                                  {busyKeyId === key.id ? (
                                    <Spinner className="size-3.5" />
                                  ) : (
                                    <RiRefreshLine className="size-4" />
                                  )}
                                </TableActionButton>
                              </AlertDialogTrigger>
                              <AlertDialogContent>
                                <AlertDialogHeader>
                                  <AlertDialogTitle icon={RiRefreshLine}>
                                    {copy.rotate}
                                  </AlertDialogTitle>
                                  <AlertDialogDescription>
                                    {copy.rotateConfirm}
                                  </AlertDialogDescription>
                                </AlertDialogHeader>
                                <AlertDialogFooter>
                                  <AlertDialogCancel>
                                    <RiCloseLine className="size-4" />
                                    <span>{cancelLabel}</span>
                                  </AlertDialogCancel>
                                  <AlertDialogAction
                                    variant="destructive"
                                    onClick={() => void rotateKey(key.id)}
                                  >
                                    <RiRefreshLine className="size-4" />
                                    <span>{copy.rotate}</span>
                                  </AlertDialogAction>
                                </AlertDialogFooter>
                              </AlertDialogContent>
                            </AlertDialog>
                            <AlertDialog>
                              <AlertDialogTrigger asChild>
                                <TableActionButton
                                  label={`${copy.revoke}: ${key.name}`}
                                  tone="destructive"
                                  disabled={
                                    key.status !== "active" ||
                                    busyKeyId === key.id
                                  }
                                  transitionKey={
                                    busyKeyId === key.id ? "revoking" : "revoke"
                                  }
                                >
                                  {busyKeyId === key.id ? (
                                    <Spinner className="size-3.5" />
                                  ) : (
                                    <RiDeleteBinLine className="size-4" />
                                  )}
                                </TableActionButton>
                              </AlertDialogTrigger>
                              <AlertDialogContent>
                                <AlertDialogHeader>
                                  <AlertDialogTitle icon={RiDeleteBinLine}>
                                    {copy.revoke}
                                  </AlertDialogTitle>
                                  <AlertDialogDescription>
                                    {copy.revokeConfirm}
                                  </AlertDialogDescription>
                                </AlertDialogHeader>
                                <AlertDialogFooter>
                                  <AlertDialogCancel>
                                    <RiCloseLine className="size-4" />
                                    <span>{cancelLabel}</span>
                                  </AlertDialogCancel>
                                  <AlertDialogAction
                                    variant="destructive"
                                    onClick={() => void revokeKey(key.id)}
                                  >
                                    <RiDeleteBinLine className="size-4" />
                                    <span>{copy.revoke}</span>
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
      </Card>

      <ResponsiveDialog open={createOpen} onOpenChange={setCreateOpen}>
        <ResponsiveDialogContent desktopClassName="max-w-2xl">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle icon={RiKey2Line}>
              {copy.createTitle}
            </ResponsiveDialogTitle>
            <ResponsiveDialogDescription>
              {copy.createSubtitle}
            </ResponsiveDialogDescription>
          </ResponsiveDialogHeader>
          <ResponsiveDialogBody>
            <div className="min-h-max min-w-0 space-y-3">
              <Field>
                <FieldLabel htmlFor="api-key-name">{copy.nameLabel}</FieldLabel>
                <Input
                  id="api-key-name"
                  value={name}
                  placeholder={copy.namePlaceholder}
                  onChange={(event) => setName(event.target.value)}
                />
              </Field>
              <Field>
                <FieldLabel>{copy.scopesTitle}</FieldLabel>
                <FieldDescription>{copy.scopesDescription}</FieldDescription>
                <div className="grid gap-3">
                  {getScopeGroups(copy).map((group) => (
                    <div key={group.key}>
                      <div className="mb-1 text-xs font-medium text-muted-foreground">
                        {group.label}
                      </div>
                      <div className="grid gap-1 pl-5">
                        {group.scopes.map((scope) => (
                          <label
                            key={scope}
                            className="flex cursor-pointer items-start gap-2 py-0.5"
                          >
                            <Checkbox
                              checked={scopes.includes(scope)}
                              onCheckedChange={() => toggleScope(scope)}
                              className="mt-0.5"
                            />
                            <div className="grid gap-0">
                              <span className="text-xs">
                                {scopeLabel(copy, scope)}
                              </span>
                              <span className="text-[11px] text-muted-foreground">
                                {scopeDescription(copy, scope)}
                              </span>
                            </div>
                          </label>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </Field>
              <Field>
                <FieldLabel>{copy.siteScopeTitle}</FieldLabel>
                <FieldDescription>{copy.siteScopeDescription}</FieldDescription>
                <SiteScopeSelector
                  ariaLabel={copy.siteScopeTitle}
                  allSitesLabel={copy.allSites}
                  selectedSiteIds={siteIds}
                  sites={sites}
                  onChange={setSiteIds}
                />
              </Field>
              <Field>
                <FieldLabel>{copy.expirationLabel}</FieldLabel>
                <Select
                  value={expiration}
                  onValueChange={(value) =>
                    setExpiration(value as ExpirationChoice)
                  }
                >
                  <SelectTrigger className="w-48">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="30">{copy.expiration30}</SelectItem>
                    <SelectItem value="90">{copy.expiration90}</SelectItem>
                    <SelectItem value="180">{copy.expiration180}</SelectItem>
                    <SelectItem value="365">{copy.expiration365}</SelectItem>
                    <SelectItem value="never">
                      {copy.expirationNever}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            </div>
          </ResponsiveDialogBody>
          <ResponsiveDialogFooter>
            <Button onClick={createKey} disabled={submitting}>
              <AutoTransition className="inline-flex items-center gap-[var(--button-content-gap)]">
                {submitting ? (
                  <span
                    key="creating"
                    className="inline-flex items-center gap-[var(--button-content-gap)]"
                  >
                    <Spinner data-icon="inline-start" />
                    {copy.creating}
                  </span>
                ) : (
                  <span
                    key="create"
                    className="inline-flex items-center gap-[var(--button-content-gap)]"
                  >
                    <RiAddLine data-icon="inline-start" />
                    {copy.create}
                  </span>
                )}
              </AutoTransition>
            </Button>
          </ResponsiveDialogFooter>
        </ResponsiveDialogContent>
      </ResponsiveDialog>

      <ResponsiveDialog open={secretOpen} onOpenChange={setSecretOpen}>
        <ResponsiveDialogContent desktopClassName="max-w-xl">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle icon={RiKey2Line}>
              {copy.oneTimeSecretTitle}
            </ResponsiveDialogTitle>
            <ResponsiveDialogDescription>
              {copy.oneTimeSecretDescription}
            </ResponsiveDialogDescription>
          </ResponsiveDialogHeader>
          <ResponsiveDialogBody>
            <div className="break-all border bg-muted/40 p-3 font-mono text-xs">
              {revealedSecret}
            </div>
          </ResponsiveDialogBody>
          <ResponsiveDialogFooter>
            <Button onClick={copySecret}>
              <RiFileCopyLine data-icon="inline-start" />
              {copy.copySecret}
            </Button>
          </ResponsiveDialogFooter>
        </ResponsiveDialogContent>
      </ResponsiveDialog>
    </div>
  );
}
