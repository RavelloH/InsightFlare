import type { ReactNode } from "react";
import { useRef, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Badge } from "@insightflare/ui/badge";
import { Button } from "@insightflare/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { Disclosure } from "@insightflare/ui/disclosure";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import { OverlayScrollbar } from "@insightflare/ui/overlay-scrollbar";
import { Slider } from "@insightflare/ui/slider";
import { Spinner } from "@insightflare/ui/spinner";
import { Switch } from "@insightflare/ui/switch";
import {
  RiBugLine,
  RiClipboardLine,
  RiCursorLine,
  RiDownloadLine,
  RiExternalLinkLine,
  RiEyeLine,
  RiFileList3Line,
  RiFileWarningLine,
  RiFingerprintLine,
  RiFocus3Line,
  RiPagesLine,
  RiPlayCircleLine,
  RiRouteLine,
  RiSave3Line,
  RiSearchLine,
  RiShieldCheckLine,
  RiSpeedUpLine,
  RiStackLine,
  RiSurveyLine,
  RiTerminalBoxLine,
  RiTimeLine,
  RiTimerFlashLine,
  RiWindowLine,
} from "@remixicon/react";

import {
  HighlightedCode,
  type HighlightedCodeLanguage,
} from "@/components/code/highlighted-code";
import {
  type AnchorConfig,
  type UiConfig,
  validAnchor,
  validUi,
} from "@/lib/events/anchor-ui";
import {
  type CommerceConfig,
  validCommerce,
} from "@/lib/events/commerce-bridge";
import { validCustomDom } from "@/lib/events/custom-dom";
import { validDataLayer } from "@/lib/events/data-layer";
import { DEFAULT_ENGAGEMENT } from "@/lib/events/engagement";
import {
  DEFAULT_FILE_DOWNLOADS,
  isFileDownloadConfig,
} from "@/lib/events/file-download";
import { isFileSelectionSetting } from "@/lib/events/file-selection";
import { validOutboundUrlTargets } from "@/lib/events/outbound-url-hook";
import { DEFAULT_NETWORK, DEFAULT_PRINT } from "@/lib/events/print-network";
import { isSiteSearchConfig } from "@/lib/events/site-search";
import type { TrackingStrength } from "@/lib/site-settings";
import {
  DEFAULT_CMP,
  DEFAULT_DEFERRED,
  DEFAULT_QUEUE,
  isTrackerFeatureSettings,
  pausedByBlockingRules,
  type TrackerFeatureSettings,
} from "@/lib/tracker-settings";
import type { FileDownloadConfig } from "@/tracker/next/config";
import {
  type SiteSearchConfig,
  TRACKER_RUNTIME_DISABLEABLE,
  type TrackerFeature,
} from "@/tracker/next/config";
import { TRACKER_PLUGIN_BYTES } from "@/tracker/next/plugin-sizes.generated";

type PluginCardFeature = TrackerFeature;

import {
  defaultLinkSettings,
  validLinkSettings,
} from "@/lib/events/link-observations";
const pluginIcons = {
  internalLinks: RiRouteLine,
  contactLinks: RiCursorLine,
  shareTracking: RiExternalLinkLine,
  visitor: RiFingerprintLine,
  hints: RiWindowLine,
  pageview: RiPagesLine,
  spa: RiRouteLine,
  lifecycle: RiTimerFlashLine,
  click: RiCursorLine,
  form: RiFileList3Line,
  outbound: RiExternalLinkLine,
  notFound: RiFileWarningLine,
  fileDownloads: RiDownloadLine,
  commerce: RiFileList3Line,
  customDom: RiPagesLine,
  dataLayer: RiStackLine,
  pwa: RiWindowLine,
  printTracking: RiFileList3Line,
  networkConnectivity: RiWindowLine,
  fileSelection: RiFileList3Line,
  engagement: RiTimerFlashLine,
  webMcp: RiTerminalBoxLine,
  cmp: RiShieldCheckLine,
  anchorNavigation: RiRouteLine,
  uiInteraction: RiFocus3Line,
  elementClick: RiFocus3Line,
  elementImpression: RiEyeLine,
  formInteraction: RiSurveyLine,
  formField: RiFileList3Line,
  clipboard: RiClipboardLine,
  htmlMedia: RiPlayCircleLine,
  siteSearch: RiSearchLine,
  youtube: RiPlayCircleLine,
  vimeo: RiPlayCircleLine,
  vitals: RiSpeedUpLine,
  debug: RiBugLine,
  deferred: RiTimeLine,
  queue: RiStackLine,
} satisfies Record<PluginCardFeature, typeof RiBugLine>;

const pluginGroups = {
  collection: [
    "visitor",
    "hints",
    "pageview",
    "spa",
    "lifecycle",
    "notFound",
    "pwa",
    "siteSearch",
    "engagement",
  ],
  links: [
    "click",
    "outbound",
    "internalLinks",
    "fileDownloads",
    "contactLinks",
    "elementClick",
    "elementImpression",
    "shareTracking",
    "anchorNavigation",
    "uiInteraction",
  ],
  forms: [
    "form",
    "formInteraction",
    "formField",
    "fileSelection",
    "clipboard",
    "printTracking",
    "customDom",
  ],
  media: ["htmlMedia", "youtube", "vimeo", "vitals", "networkConnectivity"],
  integrations: ["webMcp", "dataLayer", "commerce"],
  privacy: ["cmp", "debug", "deferred", "queue"],
} as const satisfies Record<string, readonly PluginCardFeature[]>;

const pluginUsage = {
  visitor: "automatic",
  hints: "automatic",
  pageview: "automatic",
  spa: "automatic",
  lifecycle: "automatic",
  click: "declarative",
  form: "declarative",
  outbound: "automatic",
  notFound: "automatic",
  internalLinks: "automatic",
  contactLinks: "automatic",
  shareTracking: "declarative",
  fileDownloads: "automatic",
  commerce: "onDemand",
  customDom: "declarative",
  dataLayer: "onDemand",
  pwa: "automatic",
  printTracking: "automatic",
  networkConnectivity: "automatic",
  fileSelection: "declarative",
  engagement: "automatic",
  webMcp: "onDemand",
  cmp: "consent",
  anchorNavigation: "declarative",
  uiInteraction: "onDemand",
  elementClick: "declarative",
  elementImpression: "declarative",
  formInteraction: "declarative",
  formField: "declarative",
  clipboard: "declarative",
  htmlMedia: "declarative",
  siteSearch: "onDemand",
  youtube: "onDemand",
  vimeo: "onDemand",
  vitals: "automatic",
  debug: "onDemand",
  deferred: "consent",
  queue: "delivery",
} as const satisfies Record<PluginCardFeature, string>;

const pluginExamples: Partial<
  Record<
    PluginCardFeature,
    {
      source: string;
      language: HighlightedCodeLanguage;
    }
  >
> = {
  visitor: { source: "window.insightflare.reset();", language: "javascript" },
  pageview: { source: "window.insightflare.page();", language: "javascript" },
  spa: { source: "window.insightflare.page();", language: "javascript" },
  click: {
    source:
      '<button data-insightflare-event="cta_click"\n  data-insightflare-event-section="header">\n  Get started\n</button>',
    language: "html",
  },
  form: {
    source:
      '<form data-insightflare-event="signup_submit"\n  data-insightflare-event-trigger="submit">\n  <button type="submit">Submit</button>\n</form>',
    language: "html",
  },
  fileSelection: {
    source: `<input type="file" data-insightflare-file-input="attachment">`,
    language: "html",
  },
  fileDownloads: {
    source:
      '<a download data-insightflare-file-key="handbook" href="/docs/manual.pdf">PDF</a>',
    language: "html",
  },
  youtube: {
    source:
      'const o = window.insightflare?.observeYouTubePlayer?.(iframe, "intro_video");\n// Inside the existing player PLAYING callback:\no?.observe({ kind: "playing" });\n// When the iframe is disposed: o?.destroy();',
    language: "javascript",
  },
  vimeo: {
    source:
      'const o = window.insightflare?.observeVimeoPlayer?.(iframe, "intro_video");\nplayer.on("playing", () => o?.observe({ kind: "playing" }));\n// When the iframe is disposed: o?.destroy();',
    language: "javascript",
  },
  htmlMedia: {
    source:
      '<video controls data-insightflare-media-key="intro_video"></video>',
    language: "html",
  },
  siteSearch: {
    source:
      'window.insightflare?.reportSiteSearch?.({\n  executionKey: "search_12",\n  searchKey: "docs",\n  resultCount: 0,\n});',
    language: "javascript",
  },
  cmp: {
    source: 'window.insightflare?.setAnalyticsConsent?.("analytics", state);',
    language: "javascript",
  },
  commerce: {
    source:
      'window.insightflare?.reportCommerce?.("begin_checkout", { itemCount: 2 });',
    language: "javascript",
  },
  customDom: {
    source:
      'window.dispatchEvent(new CustomEvent("if:analytics:article_bookmark", { detail: { state: "added" } }));',
    language: "javascript",
  },
  dataLayer: {
    source:
      'window.insightflare?.reportDataLayer?.("sign_up", { method: "email" });',
    language: "javascript",
  },
  pwa: {
    source:
      'sdk.reportPwaPrompt?.(prompt, "shown");\nsdk.reportPwaPrompt?.(prompt, outcome);',
    language: "javascript",
  },
  printTracking: {
    source:
      'sdk.reportPrintDialog?.("dialog_opened", "invoice");\n// Report closure, not success.\nsdk.reportPrintDialog?.("dialog_closed", "invoice");',
    language: "javascript",
  },
  webMcp: {
    source:
      'const finish = window.insightflare?.beginWebMcpCall?.("search_docs");\ntry {\n  const result = await searchDocs(input);\n  finish?.("success");\n  return result;\n} catch (error) {\n  finish?.("failure");\n  throw error;\n}',
    language: "javascript",
  },
  anchorNavigation: {
    source:
      '<a href="#configuration" data-insightflare-anchor="configuration">Configuration</a>',
    language: "html",
  },
  uiInteraction: {
    source:
      'const finish = window.insightflare?.beginUiInteraction?.("faq", false);\n// The application later confirms that its panel expanded.\nfinish?.("expand", true);',
    language: "javascript",
  },
  elementClick: {
    source: '<button data-insightflare-click="pricing_pro_cta">Pro</button>',
    language: "html",
  },
  elementImpression: {
    source:
      '<button data-insightflare-impression="pricing_pro_cta">Pro</button>',
    language: "html",
  },
  formInteraction: {
    source:
      '<form data-insightflare-form="signup">…</form>\n<script>\n// Inside your existing submit handler, before awaiting the result:\nconst finish = window.insightflare?.beginFormAttempt?.(form, event);\n// Only after the app confirms success:\nfinish?.("success");\n</script>',
    language: "html",
  },
  formField: {
    source:
      '<form data-insightflare-form="contact"><select data-insightflare-field="topic"></select></form>',
    language: "html",
  },
  clipboard: {
    source:
      '<pre data-insightflare-copy="snippet">…</pre>\n<!-- Or use data-insightflare-copy-app on a marked button and call beginCopy(button) before writing. -->',
    language: "html",
  },
  notFound: {
    source: "window.insightflare?.reportNotFound?.();",
    language: "javascript",
  },
  debug: { source: "window.insightflare.debug();", language: "javascript" },
  deferred: {
    source:
      'window.insightflareOptions = {\n  ...window.insightflareOptions,\n  mode: "pending",\n};',
    language: "javascript",
  },
  queue: { source: "window.insightflare.flush();", language: "javascript" },
};

const pluginCategory = Object.fromEntries(
  Object.entries(pluginGroups).flatMap(([group, features]) =>
    features.map((feature) => [feature, group]),
  ),
) as Record<PluginCardFeature, keyof typeof pluginGroups>;

type DeliveryField = keyof typeof DEFAULT_DEFERRED | keyof typeof DEFAULT_QUEUE;
/** Enabled, but the current site policy keeps it out of the script. */
type Suspension = "privacyBlocked" | "rulesBlocked";
type Status = "pendingEnable" | "pendingDisable" | "modified" | "invalid";
type PluginsCopy = {
  labels: Record<PluginCardFeature, string>;
  descriptions: Record<PluginCardFeature, string>;
  groups: Record<keyof typeof pluginGroups, string>;
  status: Record<Status | Suspension, string>;
  fields: Record<DeliveryField, string>;
  usage: Record<(typeof pluginUsage)[PluginCardFeature], string>;
  metadata: {
    size: string;
    category: string;
    usage: string;
    runtime: string;
    supported: string;
    projectOnly: string;
  };
  documentation: {
    show: string;
    hide: string;
    behavior: string;
    impact: string;
    usage: string;
    example: string;
    runtimeHint: string;
  };
  details: Record<
    PluginCardFeature,
    { behavior: string; impact: string; usage: string }
  >;
  sizeHint: string;
  selectedCount: string;
  selectedSize: string;
  changes: string;
  save: string;
  invalid: string;
  unavailable: string;
  sampleRate: string;
  sampleHint: string;
  downloadFields: Record<keyof FileDownloadConfig, string>;
  outboundUrlHook: { label: string; hint: string; blocked: string };
  linkFields: Record<"paths" | "hosts" | "keys" | "channels", string>;
  htmlMediaFields: {
    mediaKeys: string;
    hint: string;
    audio: string;
    video: string;
    milestones: string;
    pause: string;
  };
  siteSearchFields: Record<
    "searchKeys" | "routes" | "terms" | "routesHint" | "termsHint",
    string
  >;
  cmpFields: { category: string; timeout: string };
  privacyObservationFields: {
    contentKeys: string;
    recordClose: string;
    debounceMs: string;
    coarseHints: string;
  };
  engagementFields: Record<
    | "idleTimeoutMs"
    | "minSegmentMs"
    | "maxSegmentsPerView"
    | "grace"
    | "pointer"
    | "keyboard",
    string
  >;
  webMcpFields: {
    toolKeys: string;
    hint: string;
    maxConcurrent: string;
    maxPerMinute: string;
    recordErrors: string;
  };
  elementMarkers: string;
  elementMarkersHint: string;
  elementThreshold: string;
  elementVisibleMs: string;
  elementMaxObserved: string;
  bindingRules: string;
  bindingRulesHint: string;
  fieldRulesHint: string;
  bindingTriggers: string;
  bindingTriggerOptions: Record<"input" | "change" | "focus", string>;
  fileSelectionHint: string;
  notFoundPaths: string;
  notFoundPathsHint: string;
};

function isChanged(value: unknown, saved: unknown) {
  return JSON.stringify(value) !== JSON.stringify(saved);
}

function TrackerPluginCard({
  feature,
  copy,
  enabled,
  previousEnabled,
  changed,
  valid,
  privacy,
  locked,
  onToggle,
  expanded,
  onExpand,
  children,
}: {
  feature: PluginCardFeature;
  copy: PluginsCopy;
  enabled: boolean;
  previousEnabled: boolean;
  changed: boolean;
  valid: boolean;
  privacy?: Suspension;
  locked: boolean;
  onToggle: (enabled: boolean) => void;
  expanded: boolean;
  onExpand: (open: boolean) => void;
  children?: ReactNode;
}) {
  const id = `tracker-plugin-${feature}`;
  const Icon = pluginIcons[feature];
  const supportsRuntimeDisable = TRACKER_RUNTIME_DISABLEABLE.includes(feature);
  const status: Status | undefined = !valid
    ? "invalid"
    : enabled !== previousEnabled
      ? enabled
        ? "pendingEnable"
        : "pendingDisable"
      : changed
        ? "modified"
        : undefined;
  const hasPrivacy = Boolean(privacy && enabled);
  return (
    <Card
      role="group"
      aria-labelledby={`${id}-title`}
      data-tracker-plugin={feature}
      className="h-full min-w-0 gap-0 pb-0"
    >
      <CardHeader className="gap-3 pb-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="grid size-9 shrink-0 place-items-center bg-muted text-foreground"
              aria-hidden="true"
            >
              <Icon className="size-5" />
            </span>
            <div className="min-w-0 space-y-1">
              <CardTitle id={`${id}-title`}>
                <Label htmlFor={id} className="text-sm leading-snug">
                  {copy.labels[feature]}
                </Label>
              </CardTitle>
              <p
                data-plugin-name
                className="font-mono text-xs text-muted-foreground"
              >
                {feature}
              </p>
            </div>
          </div>
          <Switch
            id={id}
            className="mt-1"
            aria-describedby={`${id}-help${status || hasPrivacy ? ` ${id}-status` : ""}`}
            checked={enabled}
            disabled={locked}
            onCheckedChange={onToggle}
          />
        </div>
        <CardDescription id={`${id}-help`} className="text-sm leading-relaxed">
          {copy.descriptions[feature]}
        </CardDescription>
        <div className="min-w-0">
          <dl
            className="grid grid-cols-1 gap-x-6 gap-y-2 border-t pt-3 text-xs sm:grid-cols-2"
            data-plugin-metadata
          >
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
              <dt className="text-muted-foreground">{copy.metadata.size}</dt>
              <dd
                data-plugin-bytes={TRACKER_PLUGIN_BYTES[feature]}
                className="font-medium tabular-nums"
              >
                {TRACKER_PLUGIN_BYTES[feature].toLocaleString()} B
              </dd>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
              <dt className="text-muted-foreground">
                {copy.metadata.category}
              </dt>
              <dd className="font-medium">
                {copy.groups[pluginCategory[feature]]}
              </dd>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
              <dt className="text-muted-foreground">{copy.metadata.usage}</dt>
              <dd className="font-medium">
                {copy.usage[pluginUsage[feature]]}
              </dd>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
              <dt className="text-muted-foreground">{copy.metadata.runtime}</dt>
              <dd className="font-medium">
                {supportsRuntimeDisable
                  ? copy.metadata.supported
                  : copy.metadata.projectOnly}
              </dd>
            </div>
          </dl>
          <div id={`${id}-status`} data-plugin-status-region aria-live="polite">
            <AutoResizer initial={false} duration={0.2}>
              <AutoTransition
                initial={false}
                transitionKey={`${status ?? "none"}:${hasPrivacy}`}
                duration={0.14}
                type="fade"
              >
                {(status || hasPrivacy) && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-3">
                    {status && (
                      <Badge
                        data-plugin-status={status}
                        variant={
                          status === "invalid" ? "destructive" : "outline"
                        }
                        className={
                          status !== "invalid"
                            ? "border-warning-border bg-warning-surface text-warning-text"
                            : undefined
                        }
                      >
                        {copy.status[status]}
                      </Badge>
                    )}
                    {privacy && enabled && (
                      <Badge
                        variant="outline"
                        className="border-warning-border bg-warning-surface text-warning-text"
                      >
                        {copy.status[privacy]}
                      </Badge>
                    )}
                  </div>
                )}
              </AutoTransition>
            </AutoResizer>
          </div>
        </div>
      </CardHeader>
      {children !== undefined && (
        <AutoResizer initial={false}>
          <AutoTransition
            initial={false}
            duration={0.2}
            transitionKey={enabled ? "enabled" : "disabled"}
          >
            {enabled && (
              <CardContent className="border-t py-4">{children}</CardContent>
            )}
          </AutoTransition>
        </AutoResizer>
      )}
      <Disclosure
        title={
          <AutoTransition
            as="span"
            initial={false}
            transitionKey={expanded ? "expanded" : "collapsed"}
            type="fade"
            duration={0.14}
            className="inline-block"
          >
            {expanded ? copy.documentation.hide : copy.documentation.show}
          </AutoTransition>
        }
        open={expanded}
        onOpenChange={onExpand}
        className="mt-auto"
        triggerClassName="px-4"
        contentClassName="px-4"
      >
        <PluginDocumentation feature={feature} copy={copy} />
      </Disclosure>
    </Card>
  );
}

function PluginCodeExample({
  source,
  language,
}: {
  source: string;
  language: HighlightedCodeLanguage;
}) {
  return (
    <div className="min-w-0 border bg-muted/30 p-3">
      <OverlayScrollbar
        axis="horizontal"
        showEdgeMasks
        className="min-w-0 w-full text-xs leading-relaxed text-foreground"
        contentClassName="w-max min-w-full"
      >
        <pre>
          <HighlightedCode
            source={source}
            language={language}
            className="font-mono whitespace-pre"
          />
        </pre>
      </OverlayScrollbar>
    </div>
  );
}

function PluginDocumentation({
  feature,
  copy,
}: {
  feature: PluginCardFeature;
  copy: PluginsCopy;
}) {
  const details = copy.details[feature];
  const example = pluginExamples[feature];
  const supportsRuntimeDisable = TRACKER_RUNTIME_DISABLEABLE.includes(feature);
  return (
    <div
      id={`tracker-plugin-${feature}-documentation`}
      className="min-w-0 space-y-4 text-sm leading-relaxed"
    >
      <div className="space-y-1">
        <h4 className="font-medium text-foreground">
          {copy.documentation.behavior}
        </h4>
        <p>{details.behavior}</p>
      </div>
      <div className="space-y-1">
        <h4 className="font-medium text-foreground">
          {copy.documentation.impact}
        </h4>
        <p>{details.impact}</p>
      </div>
      <div className="space-y-1">
        <h4 className="font-medium text-foreground">
          {copy.documentation.usage}
        </h4>
        <p>{details.usage}</p>
      </div>
      {example && (
        <div className="space-y-2">
          <h4 className="font-medium text-foreground">
            {copy.documentation.example}
          </h4>
          <PluginCodeExample {...example} />
        </div>
      )}
      {supportsRuntimeDisable && (
        <div className="space-y-2">
          <h4 className="font-medium text-foreground">
            {copy.metadata.runtime}
          </h4>
          <p className="text-xs">{copy.documentation.runtimeHint}</p>
          <PluginCodeExample
            language="javascript"
            source={`window.insightflareOptions = {\n  ...window.insightflareOptions,\n  disable: [\n    ...(window.insightflareOptions?.disable ?? []),\n    "${feature}",\n  ],\n};`}
          />
        </div>
      )}
    </div>
  );
}

export function TrackerPlugins({
  value,
  saved,
  onChange: commit,
  outbound,
  savedOutbound,
  onOutboundChange,
  outboundUrlHookAvailable,
  withheldUrlsAllowed = true,
  sampleRate,
  savedSampleRate,
  onSampleRateChange,
  trackingStrength,
  onSave,
  unavailable,
  locked,
  saving,
  ready,
  copy,
  loading,
}: {
  value: TrackerFeatureSettings;
  saved: TrackerFeatureSettings;
  onChange: (settings: TrackerFeatureSettings) => void;
  outbound: boolean;
  savedOutbound: boolean;
  onOutboundChange: (value: boolean) => void;
  outboundUrlHookAvailable?: boolean;
  /** False while path, query or referrer blocking rules are saved. */
  withheldUrlsAllowed?: boolean;
  sampleRate: number;
  savedSampleRate: number;
  onSampleRateChange: (value: number) => void;
  trackingStrength: TrackingStrength;
  onSave: () => void;
  unavailable: boolean;
  locked: boolean;
  saving: boolean;
  ready: boolean;
  copy: PluginsCopy;
  loading: ReactNode;
}) {
  // Switching a plugin off and on again must bring its configuration back.
  const lastConfig = useRef<Partial<TrackerFeatureSettings>>({});
  function onChange(next: TrackerFeatureSettings) {
    for (const key of Object.keys(value) as (keyof TrackerFeatureSettings)[])
      if (value[key] && typeof value[key] === "object" && !next[key])
        Object.assign(lastConfig.current, { [key]: value[key] });
    commit(next);
  }
  function remembered<K extends keyof TrackerFeatureSettings>(key: K) {
    type Config = Extract<TrackerFeatureSettings[K], object>;
    const sources: Partial<TrackerFeatureSettings>[] = [
      value,
      lastConfig.current,
      saved,
    ];
    for (const source of sources) {
      const config: unknown = source[key];
      if (config && typeof config === "object") return config as Config;
    }
    return undefined;
  }
  const [commerceDraft, setCommerceDraft] = useState<string>();
  const [domDraft, setDomDraft] = useState<string>();
  const [mappingDraft, setMappingDraft] = useState<string>();
  const deferredDraft = useRef<typeof value.deferred>(false);
  const queueDraft = useRef<typeof value.queue>(false);
  type MediaCard = "htmlMedia" | "youtube" | "vimeo";
  const mediaDraft = useRef<Partial<Record<MediaCard, typeof value.htmlMedia>>>(
    {},
  );
  const [mediaKeysDraft, setMediaKeysDraft] = useState<
    Partial<Record<MediaCard, string>>
  >({});
  const savedSearchDraft = useRef<SiteSearchConfig | undefined>(undefined);
  const [siteSearchDraft, setSiteSearchDraft] = useState<
    Partial<Record<keyof SiteSearchConfig, string>>
  >({});
  const webMcpDraft = useRef<typeof value.webMcp>(false);
  const [webMcpKeysDraft, setWebMcpKeysDraft] = useState<string>();
  const positiveSampleRate = useRef(100);
  const [outboundTargetsDraft, setOutboundTargetsDraft] = useState<string>();
  const [downloadDraft, setDownloadDraft] = useState<
    Partial<Record<keyof FileDownloadConfig, string>>
  >({});
  const downloads =
    (value.fileDownloads !== true && remembered("fileDownloads")) ||
    DEFAULT_FILE_DOWNLOADS;
  const downloadFields = Object.keys(
    DEFAULT_FILE_DOWNLOADS,
  ) as (keyof FileDownloadConfig)[];
  const draftDownloads = () =>
    Object.fromEntries(
      downloadFields.map((field) => [
        field,
        downloadDraft[field] === undefined
          ? downloads[field]
          : configured404Paths(downloadDraft[field]!),
      ]),
    ) as unknown as FileDownloadConfig;
  const [anchorUiDraft, setAnchorUiDraft] = useState<
    Partial<Record<"anchorNavigation" | "uiInteraction", string>>
  >({});
  const [ruleDraft, setRuleDraft] = useState<
    Partial<Record<"elementClick" | "elementImpression", string>>
  >({});
  const [bindingDrafts, setBindingDrafts] = useState<
    Partial<Record<"formInteraction" | "clipboard" | "formField", string>>
  >({});
  const [notFoundPathsDraft, setNotFoundPaths] = useState<string>();
  const notFoundPaths =
    notFoundPathsDraft ??
    (
      (value.notFound !== true && remembered("notFound")) ||
      undefined
    )?.configuredPaths.join("\n") ??
    "";
  function configured404Paths(text: string) {
    return text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }
  const [linkDraft, setLinkDraft] = useState<Record<string, string>>({});
  const [fileSelectionDraft, setFileSelectionDraft] = useState<string>();
  const [expandedFeature, setExpandedFeature] =
    useState<PluginCardFeature | null>(null);

  function pluginValue(feature: PluginCardFeature, persisted: boolean) {
    if (feature === "outbound") return persisted ? savedOutbound : outbound;
    if (feature === "vitals") return persisted ? savedSampleRate : sampleRate;
    return (persisted ? saved : value)[feature];
  }
  const features = Object.values(pluginGroups).flat();
  const selected = features.filter((feature) =>
    Boolean(pluginValue(feature, false)),
  );
  const paused = (feature: PluginCardFeature) =>
    !withheldUrlsAllowed && pausedByBlockingRules(feature, value);
  const bytes = selected.reduce(
    (sum, feature) =>
      paused(feature) ? sum : sum + TRACKER_PLUGIN_BYTES[feature],
    0,
  );
  const outboundTargetsChanged = isChanged(
    value.outboundUrlHookTargets,
    saved.outboundUrlHookTargets,
  );
  const changes = features.filter(
    (feature) =>
      isChanged(pluginValue(feature, false), pluginValue(feature, true)) ||
      (feature === "outbound" && outboundTargetsChanged),
  ).length;
  const valid = isTrackerFeatureSettings(value);

  function renderPlugin(feature: PluginCardFeature) {
    const current = pluginValue(feature, false);
    const previous = pluginValue(feature, true);
    const enabled = Boolean(current);
    const privacy: Suspension | undefined =
      feature === "visitor" && trackingStrength === "weak"
        ? "privacyBlocked"
        : paused(feature)
          ? "rulesBlocked"
          : undefined;
    const cardProps = {
      feature,
      copy,
      enabled,
      previousEnabled: Boolean(previous),
      changed: isChanged(current, previous),
      privacy,
      valid: true,
      locked: locked || saving,
      expanded: expandedFeature === feature,
      onExpand: (open: boolean) =>
        setExpandedFeature((previous) =>
          open ? feature : previous === feature ? null : previous,
        ),
    } as const;

    if (feature === "outbound") {
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          onToggle={onOutboundChange}
          changed={cardProps.changed || outboundTargetsChanged}
          valid={
            value.outboundUrlHookTargets === undefined ||
            validOutboundUrlTargets(value.outboundUrlHookTargets)
          }
        >
          <div className="space-y-2">
            <Label htmlFor="outbound-url-hook-targets">
              {copy.outboundUrlHook.label}
            </Label>
            <textarea
              id="outbound-url-hook-targets"
              rows={3}
              className="border-input bg-transparent w-full border px-3 py-2 text-sm"
              aria-describedby="outbound-url-hook-hint"
              disabled={locked || saving}
              value={
                outboundTargetsDraft ??
                value.outboundUrlHookTargets?.join("\n") ??
                ""
              }
              onChange={(event) => {
                const text = event.currentTarget.value;
                setOutboundTargetsDraft(text);
                onChange({
                  ...value,
                  outboundUrlHookTargets: configured404Paths(text),
                });
              }}
            />
            <p
              id="outbound-url-hook-hint"
              className="text-xs text-muted-foreground"
            >
              {copy.outboundUrlHook.hint}
            </p>
            {!!value.outboundUrlHookTargets?.length &&
              !outboundUrlHookAvailable && (
                <p className="text-xs text-muted-foreground">
                  {copy.outboundUrlHook.blocked}
                </p>
              )}
          </div>
        </TrackerPluginCard>
      );
    }
    if (feature === "vitals") {
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          onToggle={(checked) => {
            if (!checked && sampleRate > 0)
              positiveSampleRate.current = sampleRate;
            onSampleRateChange(checked ? positiveSampleRate.current : 0);
          }}
        >
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="site-settings-performance-sample-rate">
                {copy.sampleRate}
              </Label>
              <span className="text-sm tabular-nums font-medium">
                {sampleRate}%
              </span>
            </div>
            <Slider
              id="site-settings-performance-sample-rate"
              min={1}
              max={100}
              disabled={locked || saving}
              step={1}
              value={[Math.max(1, sampleRate)]}
              aria-label={copy.sampleRate}
              onValueChange={(next) => onSampleRateChange(next[0] ?? 1)}
            />
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>1%</span>
              <span>100%</span>
            </div>
            <p className="text-xs text-muted-foreground">{copy.sampleHint}</p>
          </div>
        </TrackerPluginCard>
      );
    }
    if (feature === "fileSelection") {
      const config = remembered("fileSelection") ?? { rules: [] };
      const id = "site-settings-file-selection-rules";
      const text =
        fileSelectionDraft ??
        config.rules
          .map((r) =>
            [
              r.key,
              r.formKey && "form=" + r.formKey,
              r.drop && "drop",
              r.sizeBucket && "size",
            ]
              .filter(Boolean)
              .join(" "),
          )
          .join("\n");
      function parse(raw: string) {
        return raw
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const [key, ...flags] = line.split(/\s+/);
            const form = flags.filter((f) => f.startsWith("form="));
            if (
              flags.some(
                (f) => f !== "drop" && f !== "size" && !f.startsWith("form="),
              ) ||
              form.length > 1 ||
              new Set(flags).size !== flags.length
            )
              return { key: "" };
            return {
              key,
              ...(form.length ? { formKey: form[0].slice(5) } : {}),
              ...(flags.includes("drop") ? { drop: true } : {}),
              ...(flags.includes("size") ? { sizeBucket: true } : {}),
            };
          });
      }
      const valid = !enabled || isFileSelectionSetting(config);
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={valid}
          onToggle={(checked) =>
            onChange({
              ...value,
              fileSelection: checked ? { rules: parse(text) } : false,
            })
          }
        >
          <div className="space-y-2">
            <Label htmlFor={id}>{copy.bindingRules}</Label>
            <textarea
              id={id}
              rows={3}
              aria-invalid={!valid}
              aria-describedby={id + "-hint"}
              disabled={locked || saving}
              className="border-input bg-transparent w-full border px-3 py-2 text-sm"
              value={text}
              onChange={(event) => {
                const next = event.currentTarget.value;
                setFileSelectionDraft(next);
                onChange({ ...value, fileSelection: { rules: parse(next) } });
              }}
            />
            <p id={id + "-hint"} className="text-xs text-muted-foreground">
              {copy.fileSelectionHint}
            </p>
          </div>
        </TrackerPluginCard>
      );
    }
    if (
      feature === "internalLinks" ||
      feature === "contactLinks" ||
      feature === "shareTracking"
    ) {
      const config = remembered(feature) ?? defaultLinkSettings(feature);
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={!enabled || validLinkSettings(feature, config)}
          onToggle={(checked) =>
            onChange({ ...value, [feature]: checked ? config : false })
          }
        >
          {Object.entries(config).map(([field, items]) => {
            const id = feature + "-" + field;
            return (
              <div key={id} className="mt-4 space-y-2 first:mt-0">
                <Label htmlFor={id}>
                  {copy.linkFields[field as keyof typeof copy.linkFields]}
                </Label>
                <textarea
                  id={id}
                  rows={3}
                  className="border-input bg-transparent w-full border px-3 py-2 text-sm"
                  disabled={locked || saving}
                  value={linkDraft[id] ?? items.join("\n")}
                  onChange={(event) => {
                    const text = event.currentTarget.value;
                    setLinkDraft((d) => ({ ...d, [id]: text }));
                    onChange({
                      ...value,
                      [feature]: {
                        ...config,
                        [field]: configured404Paths(text),
                      },
                    });
                  }}
                />
              </div>
            );
          })}
        </TrackerPluginCard>
      );
    }
    if (feature === "fileDownloads") {
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={!enabled || isFileDownloadConfig(downloads)}
          onToggle={(checked) =>
            onChange({
              ...value,
              fileDownloads: checked ? draftDownloads() : false,
            })
          }
        >
          {downloadFields.map((field) => {
            const id = "site-settings-downloads-" + field;
            return (
              <div className="space-y-2" key={field}>
                <Label htmlFor={id}>{copy.downloadFields[field]}</Label>
                <textarea
                  id={id}
                  rows={3}
                  disabled={locked || saving}
                  className="border-input bg-transparent w-full border px-3 py-2 text-sm"
                  value={downloadDraft[field] ?? downloads[field].join("\n")}
                  onChange={(event) => {
                    const text = event.currentTarget.value;
                    setDownloadDraft((previous) => ({
                      ...previous,
                      [field]: text,
                    }));
                    onChange({
                      ...value,
                      fileDownloads: {
                        ...downloads,
                        [field]: configured404Paths(text),
                      },
                    });
                  }}
                />
              </div>
            );
          })}
        </TrackerPluginCard>
      );
    }
    if (
      feature === "htmlMedia" ||
      feature === "youtube" ||
      feature === "vimeo"
    ) {
      const config = value[feature];
      const textId = "site-settings-media-keys-" + feature;
      const fields = copy.htmlMediaFields;
      const valid =
        !config || isTrackerFeatureSettings({ ...saved, [feature]: config });
      const update = (
        changes: Partial<NonNullable<Exclude<typeof config, false>>>,
      ) => {
        if (config)
          onChange({ ...value, [feature]: { ...config, ...changes } });
      };
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={valid}
          onToggle={(checked) => {
            if (checked)
              onChange({
                ...value,
                [feature]: mediaDraft.current[feature] || {
                  mediaKeys: [],
                  mediaTypes:
                    feature === "htmlMedia" ? ["audio", "video"] : ["video"],
                  milestones: [25, 50, 75, 100],
                  reportPause: true,
                },
              });
            else {
              if (config) mediaDraft.current[feature] = config;
              const { [feature]: _, ...next } = value;
              onChange(
                saved[feature] === undefined
                  ? next
                  : { ...next, [feature]: false },
              );
            }
          }}
        >
          {config && (
            <div className="grid gap-3">
              <Label htmlFor={textId}>{fields.mediaKeys}</Label>
              <textarea
                id={textId}
                rows={3}
                placeholder="intro_video"
                aria-describedby={textId + "-hint"}
                className="border-input bg-transparent w-full border px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                value={mediaKeysDraft[feature] ?? config.mediaKeys.join("\n")}
                onChange={(e) => {
                  const text = e.currentTarget.value;
                  setMediaKeysDraft((prev) => ({ ...prev, [feature]: text }));
                  update({
                    mediaKeys: text
                      .split(/\r?\n/)
                      .map((k) => k.trim())
                      .filter(Boolean),
                  });
                }}
              />
              <p
                id={textId + "-hint"}
                className="text-xs text-muted-foreground"
              >
                {fields.hint}
              </p>
              {feature === "htmlMedia" && (
                <div className="grid grid-cols-2 gap-3">
                  {(["audio", "video"] as const).map((type) => (
                    <Label className="flex items-center gap-2" key={type}>
                      <Switch
                        checked={config.mediaTypes.includes(type)}
                        onCheckedChange={(on) =>
                          update({
                            mediaTypes: on
                              ? [...config.mediaTypes, type]
                              : config.mediaTypes.filter((t) => t !== type),
                          })
                        }
                      />
                      {fields[type]}
                    </Label>
                  ))}
                </div>
              )}
              <div className="grid gap-2">
                <p className="text-xs text-muted-foreground">
                  {fields.milestones}
                </p>
                <div className="flex flex-wrap gap-3">
                  {([25, 50, 75, 100] as const).map((step) => (
                    <Label className="flex items-center gap-2" key={step}>
                      <Switch
                        checked={config.milestones.includes(step)}
                        onCheckedChange={(on) =>
                          update({
                            milestones: on
                              ? [...config.milestones, step].sort(
                                  (a, b) => a - b,
                                )
                              : config.milestones.filter((v) => v !== step),
                          })
                        }
                      />
                      {step}%
                    </Label>
                  ))}
                </div>
              </div>
              <Label className="flex items-center gap-2">
                <Switch
                  checked={config.reportPause}
                  onCheckedChange={(reportPause) => update({ reportPause })}
                />
                {fields.pause}
              </Label>
            </div>
          )}
        </TrackerPluginCard>
      );
    }
    if (feature === "siteSearch") {
      const cfg = value.siteSearch;
      const fields = copy.siteSearchFields;
      const draft = (
        field: keyof SiteSearchConfig,
        text: string,
        previous: SiteSearchConfig,
      ) => {
        const lines = configured404Paths(text);
        if (field === "searchKeys") return { ...previous, searchKeys: lines };
        if (field === "routes")
          return {
            ...previous,
            routes: lines.map((line) => {
              const [path, params, key, mode, ...rest] = line
                .split("|")
                .map((part) => part.trim());
              return {
                path: rest.length ? "" : path,
                queryKeys:
                  params === "-" || !params
                    ? []
                    : params.split(",").map((param) => param.trim()),
                mode: mode as "url" | "app",
                ...(key && key !== "-" ? { searchKey: key } : {}),
              };
            }),
          };
        return {
          ...previous,
          terms: lines.map((line) => {
            const [term, alias, ...rest] = line
              .split("|")
              .map((part) => part.trim());
            return { term, alias: rest.length ? "" : (alias ?? "") };
          }),
        };
      };
      const valid = !cfg || isSiteSearchConfig(cfg);
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={valid}
          onToggle={(checked) => {
            if (!checked) {
              if (cfg) savedSearchDraft.current = cfg;
              onChange({ ...value, siteSearch: false });
              return;
            }
            const restored = (
              ["searchKeys", "routes", "terms"] as const
            ).reduce(
              (previous, field) =>
                siteSearchDraft[field] === undefined
                  ? previous
                  : draft(field, siteSearchDraft[field], previous),
              savedSearchDraft.current ?? {
                searchKeys: [],
                routes: [],
                terms: [],
              },
            );
            onChange({ ...value, siteSearch: restored });
          }}
        >
          {cfg &&
            (
              [
                ["searchKeys", cfg.searchKeys.join("\n"), undefined],
                [
                  "routes",
                  cfg.routes
                    .map((route) =>
                      [
                        route.path,
                        route.queryKeys.join(",") || "-",
                        route.searchKey || "-",
                        route.mode,
                      ].join(" | "),
                    )
                    .join("\n"),
                  fields.routesHint,
                ],
                [
                  "terms",
                  cfg.terms
                    .map((term) => [term.term, term.alias].join(" | "))
                    .join("\n"),
                  fields.termsHint,
                ],
              ] as const
            ).map(([field, raw, hint]) => {
              const id = "site-settings-site-search-" + field;
              return (
                <div key={field} className="mt-4 space-y-2 first:mt-0">
                  <Label htmlFor={id}>{fields[field]}</Label>
                  <textarea
                    id={id}
                    rows={3}
                    disabled={locked || saving}
                    aria-invalid={!valid}
                    aria-describedby={hint ? id + "-hint" : undefined}
                    className="border-input bg-transparent w-full border px-3 py-2 text-sm"
                    value={siteSearchDraft[field] ?? raw}
                    onChange={(event) => {
                      const text = event.currentTarget.value;
                      setSiteSearchDraft((previous) => ({
                        ...previous,
                        [field]: text,
                      }));
                      onChange({
                        ...value,
                        siteSearch: draft(field, text, cfg),
                      });
                    }}
                  />
                  {hint && (
                    <p
                      id={id + "-hint"}
                      className="text-xs text-muted-foreground"
                    >
                      {hint}
                    </p>
                  )}
                </div>
              );
            })}
        </TrackerPluginCard>
      );
    }
    if (feature === "cmp") {
      const c = value.cmp;
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={!c || isTrackerFeatureSettings({ ...saved, cmp: c })}
          onToggle={(on) =>
            onChange({
              ...value,
              cmp: on ? (remembered("cmp") ?? DEFAULT_CMP) : false,
            })
          }
        >
          {c && (
            <div className="grid gap-3">
              <Label htmlFor="cmp-category">{copy.cmpFields.category}</Label>
              <Input
                id="cmp-category"
                value={c.category}
                onChange={(e) =>
                  onChange({
                    ...value,
                    cmp: { ...c, category: e.currentTarget.value },
                  })
                }
              />
              <Label htmlFor="cmp-timeout">{copy.cmpFields.timeout}</Label>
              <Input
                id="cmp-timeout"
                type="number"
                min={0}
                max={300000}
                value={c.timeoutMs}
                onChange={(e) =>
                  onChange({
                    ...value,
                    cmp: { ...c, timeoutMs: Number(e.currentTarget.value) },
                  })
                }
              />
            </div>
          )}
        </TrackerPluginCard>
      );
    }
    if (feature === "dataLayer") {
      const cfg = value.dataLayer;
      const example = {
        maxPerMinute: 20,
        rules: [
          {
            source: "sign_up",
            target: "signup_intent",
            fields: [
              {
                from: "method",
                to: "method",
                type: "enum" as const,
                values: ["email", "social"],
              },
            ],
          },
        ],
      };
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={!cfg || isTrackerFeatureSettings({ ...saved, dataLayer: cfg })}
          onToggle={(checked) => {
            setMappingDraft(undefined);
            onChange({
              ...value,
              dataLayer: checked ? (remembered("dataLayer") ?? example) : false,
            });
          }}
        >
          {enabled && (
            <textarea
              aria-label={copy.labels.dataLayer + " JSON"}
              rows={8}
              className="w-full border bg-transparent p-2 font-mono text-xs"
              disabled={locked || saving}
              value={mappingDraft ?? JSON.stringify(cfg, null, 2)}
              onChange={(e) => {
                const raw = e.currentTarget.value;
                setMappingDraft(raw);
                let candidate: unknown;
                try {
                  candidate = JSON.parse(raw);
                } catch {}
                onChange({
                  ...value,
                  dataLayer: validDataLayer(candidate)
                    ? candidate
                    : { maxPerMinute: 20, rules: [] },
                });
              }}
            />
          )}
        </TrackerPluginCard>
      );
    }
    if (feature === "customDom") {
      const cfg = value.customDom;
      const example = {
        maxPerMinute: 20,
        rules: [
          {
            source: "if:analytics:article_bookmark",
            target: "article_bookmark",
            fields: [
              {
                from: "state",
                to: "state",
                type: "enum" as const,
                values: ["added", "removed"],
              },
            ],
          },
        ],
      };
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={!cfg || isTrackerFeatureSettings({ ...saved, customDom: cfg })}
          onToggle={(checked) => {
            setDomDraft(undefined);
            onChange({
              ...value,
              customDom: checked ? (remembered("customDom") ?? example) : false,
            });
          }}
        >
          {enabled && (
            <textarea
              aria-label={copy.labels.customDom + " JSON"}
              rows={8}
              className="w-full border bg-transparent p-2 font-mono text-xs"
              disabled={locked || saving}
              value={domDraft ?? JSON.stringify(cfg, null, 2)}
              onChange={(e) => {
                const raw = e.currentTarget.value;
                setDomDraft(raw);
                let candidate: unknown;
                try {
                  candidate = JSON.parse(raw);
                } catch {}
                onChange({
                  ...value,
                  customDom: validCustomDom(candidate)
                    ? candidate
                    : { maxPerMinute: 20, rules: [] },
                });
              }}
            />
          )}
        </TrackerPluginCard>
      );
    }
    if (feature === "commerce") {
      const cfg = value.commerce;
      const example: CommerceConfig = {
        maxPerMinute: 20,
        quoteCurrency: false,
        itemKeys: [],
        categories: [],
        targets: {
          begin_checkout: "begin_checkout",
          purchase_intent: "purchase_intent",
        },
      };
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={!cfg || isTrackerFeatureSettings({ ...saved, commerce: cfg })}
          onToggle={(checked) => {
            setCommerceDraft(undefined);
            onChange({
              ...value,
              commerce: checked ? (remembered("commerce") ?? example) : false,
            });
          }}
        >
          {enabled && (
            <textarea
              aria-label={copy.labels.commerce + " JSON"}
              rows={8}
              className="w-full border bg-transparent p-2 font-mono text-xs"
              disabled={locked || saving}
              value={commerceDraft ?? JSON.stringify(cfg, null, 2)}
              onChange={(e) => {
                const raw = e.currentTarget.value;
                setCommerceDraft(raw);
                let candidate: unknown;
                try {
                  candidate = JSON.parse(raw);
                } catch {}
                onChange({
                  ...value,
                  commerce: validCommerce(candidate)
                    ? candidate
                    : { ...example, targets: {} },
                });
              }}
            />
          )}
        </TrackerPluginCard>
      );
    }
    if (feature === "webMcp") {
      const cfg = value.webMcp;
      const fields = copy.webMcpFields;
      const keyId = "site-settings-webmcp-keys";
      const valid = !cfg || isTrackerFeatureSettings({ ...saved, webMcp: cfg });
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={valid}
          onToggle={(checked) => {
            if (checked) {
              onChange({
                ...value,
                webMcp: webMcpDraft.current || {
                  toolKeys: [],
                  recordErrors: false,
                  maxConcurrent: 4,
                  maxPerMinute: 20,
                },
              });
            } else {
              if (cfg) webMcpDraft.current = cfg;
              const next = { ...value };
              if (saved.webMcp === undefined) delete next.webMcp;
              else next.webMcp = false;
              onChange(next);
            }
          }}
        >
          {cfg && (
            <div className="grid gap-3">
              <Label htmlFor={keyId}>{fields.toolKeys}</Label>
              <textarea
                id={keyId}
                rows={3}
                value={webMcpKeysDraft ?? cfg.toolKeys.join("\n")}
                aria-describedby={keyId + "-hint"}
                placeholder="search_docs"
                className="border-input bg-transparent w-full border px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onChange={(e) => {
                  const text = e.currentTarget.value;
                  setWebMcpKeysDraft(text);
                  onChange({
                    ...value,
                    webMcp: {
                      ...cfg,
                      toolKeys: text
                        .split(/\r?\n/)
                        .map((k) => k.trim())
                        .filter(Boolean),
                    },
                  });
                }}
              />
              <p id={keyId + "-hint"} className="text-xs text-muted-foreground">
                {fields.hint}
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                {(["maxConcurrent", "maxPerMinute"] as const).map((key) => (
                  <Label key={key} className="grid gap-2">
                    {fields[key]}
                    <Input
                      type="number"
                      min={1}
                      max={key === "maxConcurrent" ? 32 : 120}
                      step={1}
                      value={Number.isNaN(cfg[key]) ? "" : cfg[key]}
                      onChange={(e) =>
                        onChange({
                          ...value,
                          webMcp: {
                            ...cfg,
                            [key]: e.currentTarget.valueAsNumber,
                          },
                        })
                      }
                    />
                  </Label>
                ))}
              </div>
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor={keyId + "-errors"}>{fields.recordErrors}</Label>
                <Switch
                  id={keyId + "-errors"}
                  checked={cfg.recordErrors}
                  onCheckedChange={(recordErrors) =>
                    onChange({ ...value, webMcp: { ...cfg, recordErrors } })
                  }
                />
              </div>
            </div>
          )}
        </TrackerPluginCard>
      );
    }
    if (feature === "anchorNavigation" || feature === "uiInteraction") {
      const configured = value[feature];
      const defaults: {
        anchorNavigation: AnchorConfig;
        uiInteraction: UiConfig;
      } = {
        anchorNavigation: {
          markers: [{ key: "configuration" }],
          allowApp: false,
          maxPerMinute: 20,
        },
        uiInteraction: {
          components: [
            {
              key: "faq",
              type: "accordion",
              actions: ["expand", "collapse"],
              options: [],
              maxPerMinute: 20,
            },
          ],
        },
      };
      const onValue = (raw: unknown) => {
        if (feature === "anchorNavigation")
          onChange({
            ...value,
            anchorNavigation:
              raw === false
                ? false
                : validAnchor(raw)
                  ? raw
                  : { ...defaults.anchorNavigation, markers: [] },
          });
        else
          onChange({
            ...value,
            uiInteraction:
              raw === false ? false : validUi(raw) ? raw : { components: [] },
          });
      };
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={
            feature === "anchorNavigation"
              ? !value.anchorNavigation || validAnchor(value.anchorNavigation)
              : !value.uiInteraction || validUi(value.uiInteraction)
          }
          onToggle={(checked) => {
            setAnchorUiDraft((prev) => ({ ...prev, [feature]: undefined }));
            onValue(
              checked ? (remembered(feature) ?? defaults[feature]) : false,
            );
          }}
        >
          {configured && (
            <textarea
              rows={8}
              aria-label={copy.labels[feature] + " JSON"}
              className="w-full border bg-transparent p-2 font-mono text-xs"
              disabled={locked || saving}
              value={
                anchorUiDraft[feature] ?? JSON.stringify(configured, null, 2)
              }
              onChange={(event) => {
                const raw = event.currentTarget.value;
                setAnchorUiDraft((prev) => ({ ...prev, [feature]: raw }));
                try {
                  onValue(JSON.parse(raw));
                } catch {
                  onValue(null);
                }
              }}
            />
          )}
        </TrackerPluginCard>
      );
    }
    if (feature === "elementClick" || feature === "elementImpression") {
      const current = value[feature];
      const detail = remembered("elementImpression") ?? {
        markers: [],
        threshold: 50,
        minVisibleMs: 1000,
        maxObserved: 100,
      };
      const text =
        ruleDraft[feature] ??
        (remembered(feature)
          ? remembered(feature)!
              .markers.map((m) =>
                [m.key, m.group ?? "", m.selector ?? ""]
                  .join("|")
                  .replace(/\|+$/u, ""),
              )
              .join("\n")
          : "");
      const parse = (s: string) =>
        s
          .split(/\r?\n/u)
          .filter((l) => l.trim())
          .map((line) => {
            const [key, group, ...selector] = line
              .split("|")
              .map((v) => v.trim());
            return {
              key,
              ...(group ? { group } : {}),
              ...(selector.length ? { selector: selector.join("|") } : {}),
            };
          });
      const apply = (s: string) =>
        onChange({
          ...value,
          [feature]:
            feature === "elementClick"
              ? { markers: parse(s) }
              : { ...detail, markers: parse(s) },
        });
      const valid = isTrackerFeatureSettings({
        ...saved,
        [feature]: current ?? false,
      });
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={valid}
          onToggle={(on) =>
            on ? apply(text) : onChange({ ...value, [feature]: false })
          }
        >
          {current && (
            <div className="grid gap-3">
              <Label htmlFor={feature + "-markers"}>
                {copy.elementMarkers}
              </Label>
              <textarea
                id={feature + "-markers"}
                rows={3}
                value={text}
                placeholder="pricing_pro_cta|plans|.pro-cta"
                aria-invalid={!valid}
                aria-describedby={feature + "-hint"}
                className="border-input bg-transparent w-full border px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onChange={(e) => {
                  const s = e.currentTarget.value;
                  setRuleDraft((prev) => ({ ...prev, [feature]: s }));
                  apply(s);
                }}
              />
              <p
                id={feature + "-hint"}
                className="text-xs text-muted-foreground"
              >
                {copy.elementMarkersHint}
              </p>
              {feature === "elementImpression" && (
                <div className="grid gap-3 sm:grid-cols-2">
                  {(
                    [
                      ["threshold", copy.elementThreshold, 1, 100],
                      ["minVisibleMs", copy.elementVisibleMs, 100, 10000],
                      ["maxObserved", copy.elementMaxObserved, 1, 100],
                    ] as const
                  ).map(([field, label, min, max]) => (
                    <Label key={field} className="grid gap-2">
                      {label}
                      <Input
                        type="number"
                        min={min}
                        max={max}
                        step={1}
                        value={Number.isNaN(detail[field]) ? "" : detail[field]}
                        onChange={(e) =>
                          onChange({
                            ...value,
                            elementImpression: {
                              ...detail,
                              [field]: e.currentTarget.valueAsNumber,
                            },
                          })
                        }
                      />
                    </Label>
                  ))}
                </div>
              )}
            </div>
          )}
        </TrackerPluginCard>
      );
    }
    if (
      feature === "formInteraction" ||
      feature === "clipboard" ||
      feature === "formField"
    ) {
      const cfg = remembered(feature) ?? { rules: [] };
      const text =
        bindingDrafts[feature] ??
        cfg.rules
          .map((r) =>
            feature === "formField"
              ? [r.formKey, r.key, r.type, r.valid ? "valid" : ""]
                  .filter(Boolean)
                  .join(" ")
              : [r.key, r.type, r.selector].filter(Boolean).join(" "),
          )
          .join("\n");
      const id = "site-settings-binding-" + feature;
      function parse(text: string) {
        return text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const [key, ...parts] = line.split(/\s+/);
            if (feature === "formField") {
              const [fieldKey, fieldType, valid, ...rest] = parts;
              return {
                formKey: key,
                key: fieldKey || "",
                type: fieldType || "",
                ...(valid === "valid" && !rest.length
                  ? { valid: true }
                  : valid
                    ? { type: "invalid" }
                    : {}),
              };
            }
            const type =
              parts.length && !/^[.#]/.test(parts[0])
                ? parts.shift()
                : undefined;
            return {
              key,
              ...(type ? { type } : {}),
              ...(parts.length ? { selector: parts.join(" ") } : {}),
            };
          });
      }
      const valid = isTrackerFeatureSettings({
        ...saved,
        [feature]: value[feature] ?? false,
      });
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={valid}
          onToggle={(checked) =>
            onChange({
              ...value,
              [feature]: checked ? { ...cfg, rules: parse(text) } : false,
            })
          }
        >
          <div className="space-y-2">
            <Label htmlFor={id}>{copy.bindingRules}</Label>
            <textarea
              id={id}
              rows={3}
              aria-invalid={!valid}
              aria-describedby={id + "-hint"}
              value={text}
              className="border-input bg-transparent w-full border px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              placeholder={
                feature === "formInteraction"
                  ? "signup signup"
                  : feature === "formField"
                    ? "contact topic select valid"
                    : "snippet code .example-snippet"
              }
              onChange={(event) => {
                const next = event.currentTarget.value;
                setBindingDrafts((previous) => ({
                  ...previous,
                  [feature]: next,
                }));
                onChange({
                  ...value,
                  [feature]: { ...cfg, rules: parse(next) },
                });
              }}
            />
            <p id={id + "-hint"} className="text-xs text-muted-foreground">
              {feature === "formField"
                ? copy.fieldRulesHint
                : copy.bindingRulesHint}
            </p>
            {feature === "formInteraction" && (
              <fieldset>
                <legend className="text-sm">{copy.bindingTriggers}</legend>
                {(["input", "change", "focus"] as const).map((t) => (
                  <label
                    key={t}
                    className="me-3 inline-flex items-center gap-1 text-sm"
                  >
                    <input
                      type="checkbox"
                      checked={(cfg.startOn ?? ["input", "change"]).includes(t)}
                      onChange={(e) => {
                        const current = cfg.startOn ?? ["input", "change"];
                        onChange({
                          ...value,
                          formInteraction: {
                            ...cfg,
                            startOn: e.currentTarget.checked
                              ? [...current, t]
                              : current.filter((x) => x !== t),
                          },
                        });
                      }}
                    />
                    {copy.bindingTriggerOptions[t]}
                  </label>
                ))}
              </fieldset>
            )}
          </div>
        </TrackerPluginCard>
      );
    }
    if (feature === "printTracking" || feature === "networkConnectivity") {
      const copyFields = copy.privacyObservationFields;
      const print = value.printTracking,
        network = value.networkConnectivity;
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={isTrackerFeatureSettings({
            ...saved,
            [feature]: value[feature] ?? false,
          })}
          onToggle={(checked) =>
            onChange({
              ...value,
              [feature]: checked
                ? feature === "printTracking"
                  ? (remembered("printTracking") ?? DEFAULT_PRINT)
                  : (remembered("networkConnectivity") ?? DEFAULT_NETWORK)
                : false,
            })
          }
        >
          {feature === "printTracking" && print && (
            <div className="space-y-3">
              <Label className="grid gap-2">
                {copyFields.contentKeys}
                <Input
                  value={print.contentKeys.join(",")}
                  onChange={(e) =>
                    onChange({
                      ...value,
                      printTracking: {
                        ...print,
                        contentKeys: e.currentTarget.value
                          .split(",")
                          .map((k) => k.trim()),
                      },
                    })
                  }
                  onBlur={() =>
                    onChange({
                      ...value,
                      printTracking: {
                        ...print,
                        contentKeys: print.contentKeys.filter(Boolean),
                      },
                    })
                  }
                />
              </Label>
              <Label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={print.recordClose}
                  onChange={(e) =>
                    onChange({
                      ...value,
                      printTracking: {
                        ...print,
                        recordClose: e.currentTarget.checked,
                      },
                    })
                  }
                />
                {copyFields.recordClose}
              </Label>
            </div>
          )}
          {feature === "networkConnectivity" && network && (
            <div className="space-y-3">
              <Label className="grid gap-2">
                {copyFields.debounceMs}
                <Input
                  type="number"
                  min={100}
                  max={5000}
                  value={
                    Number.isNaN(network.debounceMs) ? "" : network.debounceMs
                  }
                  onChange={(e) =>
                    onChange({
                      ...value,
                      networkConnectivity: {
                        ...network,
                        debounceMs: e.currentTarget.valueAsNumber,
                      },
                    })
                  }
                />
              </Label>
              <Label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={network.coarseHints}
                  onChange={(e) =>
                    onChange({
                      ...value,
                      networkConnectivity: {
                        ...network,
                        coarseHints: e.currentTarget.checked,
                      },
                    })
                  }
                />
                {copyFields.coarseHints}
              </Label>
            </div>
          )}
        </TrackerPluginCard>
      );
    }
    if (feature === "engagement") {
      const cfg = value.engagement,
        fields = copy.engagementFields;
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={isTrackerFeatureSettings({
            ...saved,
            engagement: cfg ?? false,
          })}
          onToggle={(checked) =>
            onChange({
              ...value,
              engagement: checked
                ? (remembered("engagement") ?? DEFAULT_ENGAGEMENT)
                : false,
            })
          }
        >
          {cfg && (
            <div className="space-y-3">
              {(
                ["idleTimeoutMs", "minSegmentMs", "maxSegmentsPerView"] as const
              ).map((field) => (
                <Label key={field} className="grid gap-2">
                  {fields[field]}
                  <Input
                    type="number"
                    step={1}
                    value={Number.isNaN(cfg[field]) ? "" : cfg[field]}
                    onChange={(e) =>
                      onChange({
                        ...value,
                        engagement: {
                          ...cfg,
                          [field]: e.currentTarget.valueAsNumber,
                        },
                      })
                    }
                  />
                </Label>
              ))}
              <Label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={cfg.initialActivity === "grace"}
                  onChange={(e) =>
                    onChange({
                      ...value,
                      engagement: {
                        ...cfg,
                        initialActivity: e.currentTarget.checked
                          ? "grace"
                          : "require_activity",
                      },
                    })
                  }
                />
                {fields.grace}
              </Label>
              {(["pointer", "keyboard"] as const).map((signal) => (
                <Label key={signal} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={cfg.signals.includes(signal)}
                    onChange={(e) =>
                      onChange({
                        ...value,
                        engagement: {
                          ...cfg,
                          signals: e.currentTarget.checked
                            ? [...cfg.signals, signal]
                            : cfg.signals.filter((v) => v !== signal),
                        },
                      })
                    }
                  />
                  {fields[signal]}
                </Label>
              ))}
            </div>
          )}
        </TrackerPluginCard>
      );
    }
    if (feature === "notFound") {
      const fieldId = "site-settings-not-found-paths";
      const pathsValid = isTrackerFeatureSettings({
        ...saved,
        notFound: value.notFound ?? false,
      });
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={pathsValid}
          onToggle={(checked) =>
            onChange({
              ...value,
              notFound: checked
                ? { configuredPaths: configured404Paths(notFoundPaths) }
                : false,
            })
          }
        >
          <div className="space-y-2">
            <Label htmlFor={fieldId}>{copy.notFoundPaths}</Label>
            <textarea
              id={fieldId}
              rows={3}
              value={notFoundPaths}
              placeholder="/404"
              aria-invalid={!pathsValid}
              aria-describedby={fieldId + "-hint"}
              className="border-input bg-transparent w-full border px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onChange={(event) => {
                const text = event.currentTarget.value;
                setNotFoundPaths(text);
                onChange({
                  ...value,
                  notFound: { configuredPaths: configured404Paths(text) },
                });
              }}
            />
            <p id={fieldId + "-hint"} className="text-xs text-muted-foreground">
              {copy.notFoundPathsHint}
            </p>
          </div>
        </TrackerPluginCard>
      );
    }
    if (feature === "deferred" || feature === "queue") {
      const config = value[feature];
      const valid = isTrackerFeatureSettings({ ...saved, [feature]: config });
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={valid}
          onToggle={(checked) => {
            if (feature === "deferred") {
              if (!checked && value.deferred)
                deferredDraft.current = value.deferred;
              onChange({
                ...value,
                deferred: checked
                  ? deferredDraft.current || DEFAULT_DEFERRED
                  : false,
              });
            } else {
              if (!checked && value.queue) queueDraft.current = value.queue;
              onChange({
                ...value,
                queue: checked ? queueDraft.current || DEFAULT_QUEUE : false,
              });
            }
          }}
        >
          {config && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {Object.entries(config).map(([key, current]) => (
                <Label className="grid gap-2" key={key}>
                  {copy.fields[key as DeliveryField]}
                  <Input
                    type="number"
                    step={1}
                    value={Number.isNaN(current) ? "" : current}
                    onChange={(event) =>
                      onChange({
                        ...value,
                        [feature]: {
                          ...config,
                          [key]: event.currentTarget.valueAsNumber,
                        },
                      })
                    }
                  />
                </Label>
              ))}
            </div>
          )}
        </TrackerPluginCard>
      );
    }
    return (
      <TrackerPluginCard
        key={feature}
        {...cardProps}
        onToggle={(checked) => onChange({ ...value, [feature]: checked })}
      />
    );
  }

  return (
    <Card className="lg:col-span-2">
      <CardContent className="space-y-5">
        {unavailable ? (
          <p className="text-muted-foreground">{copy.unavailable}</p>
        ) : !ready ? (
          loading
        ) : (
          <fieldset disabled={locked || saving} className="space-y-5">
            <div className="flex flex-wrap items-start gap-x-8 gap-y-3 border-b pb-4">
              <div className="space-y-1">
                <p className="text-xs text-muted-foreground">
                  {copy.selectedCount}
                </p>
                <p className="text-xl font-semibold tabular-nums leading-tight">
                  <AutoTransition
                    as="span"
                    initial={false}
                    transitionKey={selected.length}
                    duration={0.14}
                    type="fade"
                    className="inline-block"
                  >
                    {selected.length}
                  </AutoTransition>{" "}
                  <span className="text-sm font-normal text-muted-foreground">
                    / {features.length}
                  </span>
                </p>
              </div>
              <div className="space-y-1">
                <p className="text-xs text-muted-foreground">
                  {copy.selectedSize}
                </p>
                <p className="text-xl font-semibold tabular-nums leading-tight">
                  <AutoTransition
                    as="span"
                    initial={false}
                    transitionKey={bytes}
                    duration={0.14}
                    type="fade"
                    className="inline-block"
                  >
                    {bytes.toLocaleString()}
                  </AutoTransition>{" "}
                  <span className="text-sm font-normal text-muted-foreground">
                    B
                  </span>
                </p>
              </div>
              <p
                data-plugin-size-hint
                className="min-w-0 flex-[1_1_16rem] self-center text-xs text-muted-foreground"
              >
                {copy.sizeHint}
              </p>
            </div>
            <div className="space-y-7" data-plugin-grid>
              {Object.entries(pluginGroups).map(([group, groupFeatures]) => (
                <section
                  key={group}
                  aria-labelledby={`tracker-plugin-group-${group}`}
                  data-plugin-group={group}
                  className="space-y-3"
                >
                  <h3
                    id={`tracker-plugin-group-${group}`}
                    className="text-sm font-medium"
                  >
                    {copy.groups[group as keyof typeof pluginGroups]}
                  </h3>
                  <div className="space-y-4">
                    {Array.from(
                      { length: Math.ceil(groupFeatures.length / 2) },
                      (_, index) =>
                        groupFeatures.slice(index * 2, index * 2 + 2),
                    ).map((pair) => (
                      <div
                        key={pair[0]}
                        className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-2"
                        data-plugin-row
                      >
                        {pair.map((feature) => (
                          <div key={feature} className="min-w-0">
                            {renderPlugin(feature)}
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                </section>
              ))}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
              <Button
                type="button"
                disabled={locked || saving || !changes || !valid}
                onClick={onSave}
              >
                <AutoTransition
                  initial={false}
                  className="inline-flex items-center gap-[var(--button-content-gap)]"
                >
                  {saving ? (
                    <Spinner key="saving" data-icon="inline-start" />
                  ) : (
                    <RiSave3Line key="save" data-icon="inline-start" />
                  )}
                </AutoTransition>
                {copy.save}
              </Button>
              <div
                aria-live="polite"
                data-plugin-save-feedback
                className="min-w-0 text-xs text-muted-foreground"
              >
                <AutoResizer initial={false} duration={0.2}>
                  <AutoTransition
                    initial={false}
                    transitionKey={!valid ? "invalid" : changes}
                    duration={0.14}
                    type="fade"
                  >
                    {!valid ? (
                      <span role="alert" className="text-destructive">
                        {copy.invalid}
                      </span>
                    ) : changes > 0 ? (
                      copy.changes.replace("{count}", String(changes))
                    ) : null}
                  </AutoTransition>
                </AutoResizer>
              </div>
            </div>
          </fieldset>
        )}
      </CardContent>
    </Card>
  );
}
