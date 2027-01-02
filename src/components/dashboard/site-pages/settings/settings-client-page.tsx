import { useEffect, useMemo, useRef, useState } from "react";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import {
  siteConfigQueryOptions,
  siteSnippetQueryOptions,
} from "@/lib/dashboard/management-query-options";
import type { SiteData } from "@/lib/dashboard-api/client/edge";
import { navigateWithTransition } from "@/lib/page-transition";
import { normalizeWebDomain } from "@/lib/project-type";
import { useRouter, useSearchParams } from "@/lib/router";
import type { SiteSettingsConfig } from "@/lib/site-settings";

import {
  AiCloudflareSettings,
  useAiCloudflareDraft,
} from "./ai-cloudflare-settings";
import { BasicSection } from "./basic-section";
import { CollectionSection } from "./collection-section";
import { DangerSection } from "./danger-section";
import { InsightsSection, useInsightSettings } from "./insights-section";
import { LeaveDialog, useLeaveGuard } from "./leave-guard";
import { ReportsSection } from "./reports-section";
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
  reportsChange,
  rulesChange,
  type SectionChange,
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
import {
  readSettingsSection,
  usePublishUnsavedSections,
} from "./settings-sections";
import { TrackerPlugins } from "./tracker-plugins";

const BASIC_FORM_ID = "site-settings-basic";

function resolveCollectorEndpoint(
  snippet: string | undefined,
  origin: string,
): string | undefined {
  const srcMatch = snippet?.match(/\bsrc="([^"]+)"/);
  for (const candidate of [srcMatch?.[1], origin]) {
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return new URL("/submit", parsed.origin).href;
      }
    } catch {
      // Ignore invalid candidates and try the next fallback.
    }
  }
  return undefined;
}

/** The same movement as changing pages, only shorter. */
const sectionTransition = {
  initial: { opacity: 0, y: 12 },
  animate: { opacity: 1, y: 0 },
  exit: { opacity: 0, y: 12 },
};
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
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const copy = messages.siteSettings;
  const section = readSettingsSection(searchParams.get("section"));
  const aiCloudflareDraft = useAiCloudflareDraft();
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
      reports: reportsChange(config),
    }),
    [config, errors, serverOnly],
  );
  const insights = useInsightSettings(site.id, messages);
  const infoPatch = siteInfoPatch(info, savedInfo);
  const dirty = {
    basic: Object.keys(infoPatch).length > 0,
    collection: changes.collection.dirty,
    plugins: changes.plugins.dirty,
    rules: changes.rules.dirty,
    reports: changes.reports.dirty,
    insights: insights.dirty,
  };
  const { blocker, allowLeavingTo } = useLeaveGuard(
    Object.values(dirty).some(Boolean),
  );

  usePublishUnsavedSections(dirty);

  const shownSection = useRef(section);
  useEffect(() => {
    if (shownSection.current === section) return;
    shownSection.current = section;
    pageRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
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
      if (target === "reports")
        void queryClient.invalidateQueries({
          queryKey: ["dashboard", "revenue-report", site.id],
        });
      toast.success(
        target === "reports"
          ? copy.toasts.saved
          : `${copy.toasts.saved} ${copy.toasts.settingsPropagationHint}`,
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
  const shared = { saving: busy === "save", disabled, copy };
  const saveBar =
    section === "basic" ? (
      <SettingsSaveBar
        {...shared}
        dirty={dirty.basic}
        form={BASIC_FORM_ID}
        onDiscard={() => {
          setInfo(savedInfo);
          setInvalidDomain(false);
        }}
      />
    ) : section === "danger" ? null : section === "insights" ? (
      <SettingsSaveBar
        saving={insights.saving}
        disabled={disabled}
        copy={copy}
        dirty={insights.dirty}
        onDiscard={insights.discard}
        onSave={insights.save}
      />
    ) : (
      <SettingsSaveBar
        {...shared}
        dirty={changes[section].dirty}
        valid={changes[section].valid}
        onDiscard={() =>
          setConfig((current) => discardSection(current, section))
        }
        onSave={() => saveConfig(section)}
      />
    );

  return (
    <div ref={pageRef} className="scroll-mt-44 space-y-6">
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
      <AutoTransition
        initial={false}
        transitionKey={section}
        duration={0.18}
        customVariants={sectionTransition}
      >
        {section === "basic" ? (
          <form
            id={BASIC_FORM_ID}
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
        ) : section === "insights" ? (
          <SettingsReady
            key={section}
            status={insights.status}
            loadingLabel={messages.common.loading}
            errorLabel={messages.insights.loadFailed}
          >
            <InsightsSection
              state={insights}
              disabled={disabled || insights.saving}
              locale={locale}
              messages={messages}
            />
          </SettingsReady>
        ) : (
          <SettingsReady
            key={section}
            status={status}
            loadingLabel={messages.common.loading}
            errorLabel={copy.toasts.settingsLoadFailed}
          >
            <div className="space-y-4">
              {section === "collection" ? (
                <>
                  <CollectionSection {...configProps} />
                  <AiCloudflareSettings
                    draft={aiCloudflareDraft}
                    key={site.id}
                    siteId={site.id}
                    userId={userId}
                    domain={savedInfo.domain}
                    locale={locale}
                    copy={copy.aiCloudflare}
                  />
                </>
              ) : section === "plugins" ? (
                <SettingsSection
                  title={copy.plugins.title}
                  description={copy.plugins.description}
                >
                  <TrackerPlugins
                    siteId={site.id}
                    endpoint={resolveCollectorEndpoint(
                      scriptSnippetQuery.data,
                      origin,
                    )}
                    value={config.draft.plugins}
                    saved={config.saved.plugins}
                    issues={config.pluginIssues}
                    onChange={(plugins) => editConfig({ plugins })}
                    pageUrlHookAvailable={
                      config.saved.pageUrlHookEnabled &&
                      config.pageUrlHookAllowed
                    }
                    beforeSend={config.saved.beforeSendEnabled}
                    trackingStrength={config.saved.trackingStrength}
                    respectPrivacySignals={config.saved.respectPrivacySignals}
                    locked={disabled}
                    unavailable={serverOnly}
                    locale={locale}
                    copy={copy.plugins}
                  />
                </SettingsSection>
              ) : section === "reports" ? (
                <ReportsSection
                  state={config}
                  onChange={editConfig}
                  disabled={disabled}
                  locale={locale}
                  messages={messages}
                />
              ) : (
                <RulesSection
                  {...configProps}
                  errors={errors}
                  locale={locale}
                />
              )}
            </div>
          </SettingsReady>
        )}
      </AutoTransition>
      {saveBar}
      <LeaveDialog blocker={blocker} copy={copy.unsaved} />
    </div>
  );
}
