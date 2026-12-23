import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@insightflare/ui/button";
import { PageHeading } from "@insightflare/ui/page-heading";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import {
  managementQueryOptions,
  type SiteSettingsInitialData,
} from "@/lib/dashboard/management-data";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type { SiteData } from "@/lib/dashboard-api/client/edge";
import { navigateWithTransition } from "@/lib/page-transition";
import { normalizeWebDomain } from "@/lib/project-type";
import { usePathname, useRouter, useSearchParams } from "@/lib/router";
import {
  normalizeSiteScriptSettings,
  type SiteSettingsConfig,
} from "@/lib/site-settings";

import { BasicSection } from "./basic-section";
import { CollectionSection } from "./collection-section";
import { DangerSection } from "./danger-section";
import { LeaveDialog, useLeaveGuard } from "./leave-guard";
import { RulesSection } from "./rules-section";
import {
  blockingErrors,
  collectionChange,
  type ConfigDraft,
  type ConfigSectionId,
  discardSection,
  mergeConfigState,
  pluginsChange,
  readConfigState,
  readSettingsSection,
  rulesChange,
  type SectionChange,
  type SettingsSectionId,
  siteInfo,
  siteInfoPatch,
} from "./settings-draft";
import {
  SettingsReady,
  SettingsSaveBar,
  SettingsSection,
} from "./settings-fields";
import {
  postJson,
  resolveSiteSlug,
  type SiteSettingsClientPageProps,
} from "./settings-model";
import { SettingsNav } from "./settings-nav";
import { TrackerPlugins } from "./tracker-plugins";

export function siteConfigQueryOptions(
  userId: string,
  siteId: string,
  deferred?: SiteSettingsClientPageProps["deferredConfig"],
  retainInFlight = false,
) {
  return managementQueryOptions(
    ["dashboard", "site-config", siteId, userId],
    (signal) =>
      requestAdminService<SiteSettingsConfig>("site-config", {
        params: { siteId },
        signal,
      }),
    (snapshot: Pick<SiteSettingsInitialData, "config" | "fetchedAt">) =>
      snapshot.config,
    deferred,
    retainInFlight,
  );
}
export function siteSnippetQueryOptions(
  userId: string,
  siteId: string,
  deferred?: SiteSettingsClientPageProps["deferredSnippet"],
  retainInFlight = false,
) {
  return managementQueryOptions(
    ["dashboard", "site-script-snippet", siteId, userId],
    async (signal) =>
      (
        await requestAdminService<{
          siteId: string;
          src: string;
          snippet: string;
        }>("script-snippet", { params: { siteId }, signal })
      ).snippet,
    (snapshot: Pick<SiteSettingsInitialData, "scriptSnippet" | "fetchedAt">) =>
      snapshot.scriptSnippet,
    deferred,
    retainInFlight,
  );
}
export function SettingsClientPage({
  locale,
  messages,
  teamSlug,
  activeTeamId,
  siteSlug,
  teams,
  site,
  initialData = null,
  userId = "",
  deferredConfig,
  deferredSnippet,
}: SiteSettingsClientPageProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const copy = messages.siteSettings;
  const section = readSettingsSection(searchParams.get("section"));
  const pageRef = useRef<HTMLDivElement>(null);

  const [savedInfo, setSavedInfo] = useState(() => siteInfo(site));
  const [info, setInfo] = useState(savedInfo);
  const [invalidDomain, setInvalidDomain] = useState(false);
  const [config, setConfig] = useState(() =>
    readConfigState(initialData?.config),
  );
  const [configLoaded, setConfigLoaded] = useState(
    Boolean(initialData?.config),
  );
  const [busy, setBusy] = useState<"save" | "transfer" | "delete" | null>(null);
  const [origin, setOrigin] = useState(initialData?.origin ?? "");
  const snippetErrorShown = useRef(false);

  const serverOnly = !savedInfo.domain.trim();
  const siteConfigQuery = useQuery({
    ...siteConfigQueryOptions(userId, site.id, deferredConfig),
    initialData: initialData?.config,
    initialDataUpdatedAt: initialData?.fetchedAt,
    enabled: typeof window !== "undefined",
  });
  const scriptSnippetQuery = useQuery({
    ...siteSnippetQueryOptions(userId, site.id, deferredSnippet),
    initialData: initialData?.scriptSnippet || undefined,
    initialDataUpdatedAt: initialData?.fetchedAt,
    enabled: typeof window !== "undefined" && !serverOnly,
  });

  useEffect(() => setOrigin(window.location.origin), []);
  // Later refetches must not replace what is being edited.
  useEffect(() => {
    if (configLoaded || siteConfigQuery.isPending) return;
    if (siteConfigQuery.data) {
      setConfig((current) => mergeConfigState(current, siteConfigQuery.data));
      setConfigLoaded(true);
    } else if (siteConfigQuery.isError)
      toast.error(copy.toasts.settingsLoadFailed);
  }, [
    configLoaded,
    copy.toasts.settingsLoadFailed,
    siteConfigQuery.data,
    siteConfigQuery.isError,
    siteConfigQuery.isPending,
  ]);
  useEffect(() => {
    if (!scriptSnippetQuery.isError || snippetErrorShown.current) return;
    snippetErrorShown.current = true;
    toast.error(copy.toasts.scriptLoadFailed);
  }, [copy.toasts.scriptLoadFailed, scriptSnippetQuery.isError]);

  const status = configLoaded
    ? "ready"
    : siteConfigQuery.isError
      ? "error"
      : "loading";
  const errors = useMemo(
    () => blockingErrors(config.draft.blocking),
    [config.draft.blocking],
  );
  const changes: Record<ConfigSectionId, SectionChange> = useMemo(
    () => ({
      collection: collectionChange(config, serverOnly),
      plugins: pluginsChange(config),
      rules: rulesChange(config, errors),
    }),
    [config, errors, serverOnly],
  );
  const infoPatch = siteInfoPatch(info, savedInfo);
  const dirty = {
    basic: Object.keys(infoPatch).length > 0,
    collection: changes.collection.dirty,
    plugins: changes.plugins.dirty,
    rules: changes.rules.dirty,
  };
  const { blocker, allowLeavingTo } = useLeaveGuard(
    Object.values(dirty).some(Boolean),
  );

  function sectionHref(next: SettingsSectionId) {
    const params = new URLSearchParams(searchParams);
    if (next === "basic") params.delete("section");
    else params.set("section", next);
    const query = params.toString();
    return pathname + (query ? "?" + query : "");
  }

  const shownSection = useRef(section);
  useEffect(() => {
    if (shownSection.current === section) return;
    shownSection.current = section;
    pageRef.current?.scrollIntoView({ block: "start" });
  }, [section]);

  function editConfig(patch: Partial<ConfigDraft>) {
    setConfig((current) => ({
      ...current,
      draft: { ...current.draft, ...patch },
    }));
  }

  /** Runs one request at a time and reports how it failed. */
  async function run(
    action: NonNullable<typeof busy>,
    failed: string,
    work: () => Promise<void>,
  ) {
    if (busy) return;
    setBusy(action);
    try {
      await work();
    } catch (error) {
      toast.error((error instanceof Error && error.message) || failed);
    } finally {
      setBusy(null);
    }
  }

  function leaveFor(path: string) {
    allowLeavingTo(path);
    navigateWithTransition(router, path);
  }

  function updateSite(patch: Record<string, unknown>) {
    return postJson<SiteData>(
      "sites",
      { intent: "update", siteId: site.id, ...patch },
      "PATCH",
    );
  }

  function saveInfo() {
    if (!dirty.basic) return;
    if (info.name.trim().length < 2) {
      toast.error(copy.toasts.invalidInput);
      return;
    }
    if (infoPatch.domain !== undefined && !normalizeWebDomain(info.domain)) {
      setInvalidDomain(true);
      return;
    }
    void run("save", copy.toasts.saveFailed, async () => {
      const updated = await updateSite({
        name: info.name.trim(),
        ...infoPatch,
      });
      const next = siteInfo(updated);
      setInfo(next);
      setSavedInfo(next);
      toast.success(copy.toasts.saved);
      if (next.projectSlug !== siteSlug)
        leaveFor(`/${locale}/app/${teamSlug}/${next.projectSlug}/settings`);
      else router.refresh();
    });
  }

  function saveConfig(target: ConfigSectionId) {
    const {
      dirty: changed,
      valid,
      config: patch,
      blockingPatch,
    } = changes[target];
    if (!configLoaded || !changed || !valid) return;
    void run("save", copy.toasts.saveFailed, async () => {
      const response = await postJson<SiteSettingsConfig>("site-config", {
        siteId: site.id,
        config: patch,
        ...(blockingPatch ? { blockingPatch } : {}),
      });
      // Returning to this page within the cache lifetime must start from what
      // was saved, not from the response this visit loaded.
      queryClient.setQueryData(
        siteConfigQueryOptions(userId, site.id).queryKey,
        response,
      );
      setConfig((current) => mergeConfigState(current, response, target));
      toast.success(
        `${copy.toasts.saved} ${copy.toasts.settingsPropagationHint}`,
      );
    });
  }

  function deleteSite() {
    void run("delete", copy.toasts.deleteFailed, async () => {
      await postJson("sites", { intent: "remove", siteId: site.id }, "PATCH");
      toast.success(copy.toasts.deleted);
      leaveFor(`/${locale}/app/${teamSlug}`);
      router.refresh();
    });
  }

  function transferSite(teamId: string) {
    const target = teams.find((team) => team.id === teamId);
    if (!target || teamId === activeTeamId) return;
    void run("transfer", copy.toasts.transferFailed, async () => {
      const updated = await updateSite({ teamId });
      toast.success(copy.toasts.transferred);
      leaveFor(`/${locale}/app/${target.slug}/${resolveSiteSlug(updated)}`);
      router.refresh();
    });
  }

  const disabled = busy !== null;
  const configProps = {
    state: config,
    onChange: editConfig,
    disabled,
    serverOnly,
    copy,
  };
  const saveBar = (target: ConfigSectionId) => (
    <SettingsSaveBar
      dirty={changes[target].dirty}
      valid={changes[target].valid}
      saving={busy === "save"}
      disabled={disabled}
      copy={copy}
      onDiscard={() => setConfig((current) => discardSection(current, target))}
      onSave={() => saveConfig(target)}
    />
  );

  return (
    <div ref={pageRef} className="scroll-mt-32 space-y-6">
      {status === "error" ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 border p-3 text-sm text-muted-foreground"
        >
          <span>{copy.toasts.settingsLoadFailed}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void siteConfigQuery.refetch()}
          >
            {messages.notificationCenter.refresh}
          </Button>
        </div>
      ) : null}
      <PageHeading title={copy.title} subtitle={copy.subtitle} />

      <div className="flex flex-col gap-6 lg:flex-row lg:gap-8">
        <SettingsNav
          current={section}
          dirty={dirty}
          href={sectionHref}
          onSelect={(next) => router.push(sectionHref(next), { scroll: false })}
          copy={copy}
        />
        <div className="min-w-0 flex-1">
          {section === "basic" ? (
            <form
              className="space-y-4"
              onSubmit={(event) => {
                event.preventDefault();
                saveInfo();
              }}
            >
              <BasicSection
                info={info}
                onChange={(patch) => {
                  if (patch.domain !== undefined) setInvalidDomain(false);
                  setInfo((current) => ({ ...current, ...patch }));
                }}
                disabled={disabled}
                serverOnly={serverOnly}
                invalidDomain={invalidDomain}
                origin={origin}
                script={serverOnly ? "" : (scriptSnippetQuery.data ?? "")}
                loadingScript={!serverOnly && scriptSnippetQuery.isPending}
                messages={messages}
              />
              <SettingsSaveBar
                dirty={dirty.basic}
                saving={busy === "save"}
                disabled={disabled}
                copy={copy}
                onDiscard={() => {
                  setInfo(savedInfo);
                  setInvalidDomain(false);
                }}
              />
            </form>
          ) : section === "danger" ? (
            <DangerSection
              teams={teams}
              activeTeamId={activeTeamId}
              disabled={disabled}
              transferring={busy === "transfer"}
              deleting={busy === "delete"}
              onTransfer={transferSite}
              onDelete={deleteSite}
              messages={messages}
            />
          ) : (
            <SettingsReady
              key={section}
              status={status}
              loadingLabel={messages.common.loading}
              errorLabel={copy.toasts.settingsLoadFailed}
            >
              <div className="space-y-4">
                {section === "collection" ? (
                  <CollectionSection {...configProps} />
                ) : section === "plugins" ? (
                  <SettingsSection
                    id="site-settings-plugins"
                    title={copy.plugins.title}
                    description={copy.plugins.description}
                  >
                    <TrackerPlugins
                      value={config.draft.trackerFeatures}
                      saved={config.saved.trackerFeatures}
                      onChange={(trackerFeatures) =>
                        editConfig({ trackerFeatures })
                      }
                      outbound={config.draft.autoTrackOutboundLinks}
                      savedOutbound={config.saved.autoTrackOutboundLinks}
                      onOutboundChange={(autoTrackOutboundLinks) =>
                        editConfig({ autoTrackOutboundLinks })
                      }
                      outboundUrlHookAvailable={
                        config.saved.pageUrlHookEnabled &&
                        config.pageUrlHookAllowed
                      }
                      withheldUrlsAllowed={config.pageUrlHookAllowed}
                      sampleRate={config.draft.performanceSampleRate}
                      savedSampleRate={config.saved.performanceSampleRate}
                      onSampleRateChange={(performanceSampleRate) =>
                        editConfig({
                          performanceSampleRate: normalizeSiteScriptSettings({
                            performanceSampleRate,
                          }).performanceSampleRate,
                        })
                      }
                      trackingStrength={config.saved.trackingStrength}
                      locked={disabled}
                      unavailable={serverOnly}
                      copy={copy.plugins}
                    />
                  </SettingsSection>
                ) : (
                  <RulesSection
                    {...configProps}
                    errors={errors}
                    locale={locale}
                  />
                )}
                {saveBar(section)}
              </div>
            </SettingsReady>
          )}
        </div>
      </div>
      <LeaveDialog blocker={blocker} copy={copy.unsaved} />
    </div>
  );
}
