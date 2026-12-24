import type { ReactNode } from "react";
import { useState } from "react";
import type { FileDownloadConfig } from "@insightflare/sdk-config/file-download";
import { DEFAULT_FILE_DOWNLOADS } from "@insightflare/sdk-config/file-download";
import type {
  PluginConfig,
  PluginIssue,
  PluginSettings,
} from "@insightflare/sdk-config/plugin-settings";
import { pluginIssue } from "@insightflare/sdk-config/plugin-settings";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import { TRACKER_RUNTIME_DISABLEABLE } from "@insightflare/sdk-config/plugins";
import type {
  DEFAULT_DEFERRED,
  DEFAULT_QUEUE,
  TrackerFeatureSettings,
} from "@insightflare/sdk-config/settings";
import {
  hasConflictingBridgeMappings,
  pausedByBlockingRules,
  planTrackerBuild,
} from "@insightflare/sdk-config/settings";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Badge } from "@insightflare/ui/badge";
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
import { Switch } from "@insightflare/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@insightflare/ui/tabs";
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
import { intlLocale } from "@/lib/dashboard/format";
import { DEFAULT_LOCALE, type Locale } from "@/lib/i18n/config";
import type { TrackingStrength } from "@/lib/site-settings";

import { AnimatedMessage } from "./animated-message";
import { formatScriptSize, useScriptSizes } from "./script-size";
import { pluginChanged, type PluginIssues } from "./settings-draft";
import { SettingsTextarea } from "./settings-textarea";
import {
  BindingEditor,
  ElementEditor,
  FileSelectionEditor,
  FormFieldEditor,
  SiteSearchEditor,
} from "./tracker-marker-editors";
import {
  AnchorEditor,
  CommerceEditor,
  MappingEditor,
  type RuleFieldsCopy,
  SwitchField,
  UiEditor,
} from "./tracker-rule-editors";

type PluginCardFeature = TrackerFeature;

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
  collection: ["visitor", "hints", "pageview", "spa", "lifecycle"],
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
    "siteSearch",
    "engagement",
    "clipboard",
    "fileSelection",
    "printTracking",
  ],
  media: [
    "vitals",
    "notFound",
    "htmlMedia",
    "youtube",
    "vimeo",
    "networkConnectivity",
    "pwa",
  ],
  integrations: ["dataLayer", "customDom", "commerce", "webMcp"],
  privacy: ["cmp", "debug", "deferred", "queue"],
} as const satisfies Record<string, readonly PluginCardFeature[]>;

const pluginFilters = ["all", "enabled", "changed"] as const;
type PluginFilter = (typeof pluginFilters)[number];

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
  internalLinks: "configure",
  contactLinks: "automatic",
  shareTracking: "declarative",
  fileDownloads: "automatic",
  commerce: "onDemand",
  customDom: "onDemand",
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
  siteSearch: "configure",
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
  pageview: {
    source: `// Only if this plugin is off:
window.insightflare?.page();`,
    language: "javascript",
  },
  spa: {
    source: `// Only if this plugin is off, after each route change:
window.insightflare?.page();`,
    language: "javascript",
  },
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
  internalLinks: {
    source:
      '<a href="/pricing" data-insightflare-key="header_pricing">Pricing</a>',
    language: "html",
  },
  contactLinks: {
    source: '<button data-insightflare-contact="email">Email us</button>',
    language: "html",
  },
  shareTracking: {
    source: `<button data-insightflare-share="copy_link">Copy link</button>

<!-- Or report the result, without the attribute: -->
<script>
  async function share() {
    const finish = window.insightflare?.beginShare?.("native");
    try {
      await navigator.share({ url: location.href });
      finish?.("completed");
    } catch (error) {
      finish?.(error.name === "AbortError" ? "cancelled" : "failed");
    }
  }
</script>`,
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
    source: `let video, timer;
const kinds = { 0: "ended", 1: "playing", 2: "pause", 3: "buffering" };
const send = (kind) =>
  video?.observe({
    kind,
    position: player.getCurrentTime(),
    duration: player.getDuration(),
    rate: player.getPlaybackRate(),
  });

const player = new YT.Player("player", {
  events: {
    onReady() {
      video = window.insightflare?.observeYouTubePlayer?.(
        player.getIframe(),
        "intro_video",
      );
      timer = setInterval(() => send("progress"), 1000);
    },
    onStateChange({ data }) {
      if (kinds[data]) send(kinds[data]);
    },
    onError() {
      video?.observe({ kind: "error" });
    },
  },
});

// When you remove the player:
clearInterval(timer);
video?.destroy();`,
    language: "javascript",
  },
  vimeo: {
    source: `const player = new Vimeo.Player(iframe);
const video = window.insightflare?.observeVimeoPlayer?.(iframe, "intro_video");
let rate = 1;
const send = (kind) => ({ seconds, duration }) =>
  video?.observe({ kind, position: seconds, duration, rate });

player.on("playing", send("playing"));
player.on("timeupdate", send("progress"));
player.on("pause", send("pause"));
player.on("ended", send("ended"));
player.on("error", () => video?.observe({ kind: "error" }));
player.on("playbackratechange", (event) => {
  rate = event.playbackRate;
});

// When you remove the player:
video?.destroy();`,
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
    source: `// The visitor accepts analytics:
window.insightflare?.setAnalyticsConsent?.("analytics", "granted");

// The visitor declines or withdraws consent:
window.insightflare?.setAnalyticsConsent?.("analytics", "denied");`,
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
    source: `// installEvent is the saved beforeinstallprompt event.
window.insightflare?.reportPwaPrompt?.(installEvent, "shown");

// After the visitor chooses:
const { outcome } = await installEvent.userChoice;
window.insightflare?.reportPwaPrompt?.(installEvent, outcome);`,
    language: "javascript",
  },
  printTracking: {
    source: `// Just before you open the print dialog:
window.insightflare?.reportPrintDialog?.("dialog_opened", "invoice");
window.print();`,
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
    source: `// Before the change. false means the panel is closed:
const finish = window.insightflare?.beginUiInteraction?.("faq", false);

// After the panel has opened:
finish?.("expand", true);`,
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
    source: `<form data-insightflare-form="signup">…</form>

<script>
  const form = document.querySelector("[data-insightflare-form=signup]");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const finish = window.insightflare?.beginFormAttempt?.(form, event);
    const saved = await submitForm(form);
    finish?.(saved ? "success" : "failure");
  });
</script>`,
    language: "html",
  },
  formField: {
    source:
      '<form data-insightflare-form="contact"><select data-insightflare-field="topic"></select></form>',
    language: "html",
  },
  clipboard: {
    source: `<pre data-insightflare-copy="snippet">…</pre>

<button data-insightflare-copy="snippet" data-insightflare-copy-app>Copy</button>
<script>
  const button = document.querySelector("[data-insightflare-copy-app]");
  button.addEventListener("click", async () => {
    const finish = window.insightflare?.beginCopy?.(button);
    await navigator.clipboard.writeText(code);
    finish?.("confirmed");
  });
</script>`,
    language: "html",
  },
  notFound: {
    source: "window.insightflare?.reportNotFound?.();",
    language: "javascript",
  },
  debug: { source: "window.insightflare.debug();", language: "javascript" },
  deferred: {
    source: `// Before the tracking script:
window.insightflareOptions = {
  ...window.insightflareOptions,
  mode: "pending",
};

// The visitor accepts:
window.insightflare?.setMode("active");

// The visitor declines:
window.insightflare?.setMode("disabled");`,
    language: "javascript",
  },
  queue: { source: "window.insightflare.flush();", language: "javascript" },
};

type DeliveryField = keyof typeof DEFAULT_DEFERRED | keyof typeof DEFAULT_QUEUE;
/** Enabled, but the current site policy keeps it out of the script. */
type Suspension = "privacyBlocked" | "rulesBlocked";
type Status = "pendingEnable" | "pendingDisable" | "modified" | PluginIssue;
type PluginsCopy = {
  labels: Record<PluginCardFeature, string>;
  descriptions: Record<PluginCardFeature, string>;
  groups: Record<keyof typeof pluginGroups, string>;
  status: Record<Status | Suspension, string>;
  fields: Record<DeliveryField, string>;
  usage: Record<(typeof pluginUsage)[PluginCardFeature], string>;
  metadata: {
    adds: string;
    saves: string;
    usage: string;
    runtime: string;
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
  compressedSize: string;
  uncompressedSize: string;
  filters: Record<PluginFilter | "label" | "search" | "empty", string>;
  selectedCount: string;
  selectedSize: string;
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
    "searchKeys" | "routes" | "terms" | "termsHint",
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
  elementThreshold: string;
  elementVisibleMs: string;
  elementMaxObserved: string;
  bindingTriggers: string;
  bindingTriggerOptions: Record<"input" | "change" | "focus", string>;
  ruleFields: RuleFieldsCopy;
  notFoundPaths: string;
  notFoundPathsHint: string;
};

function TrackerPluginCard({
  feature,
  copy,
  bytes,
  enabled,
  previousEnabled,
  changed,
  valid,
  issue,
  privacy,
  locked,
  onToggle,
  expanded,
  onExpand,
  children,
}: {
  feature: PluginCardFeature;
  copy: PluginsCopy;
  /** Compressed size next to the other selected plugins, once measured. */
  bytes: number | undefined;
  enabled: boolean;
  previousEnabled: boolean;
  changed: boolean;
  valid: boolean;
  /** The stored value could not be used. */
  issue?: PluginIssue;
  privacy?: Suspension;
  locked: boolean;
  onToggle: (enabled: boolean) => void;
  expanded: boolean;
  onExpand: (open: boolean) => void;
  children?: ReactNode;
}) {
  const id = `tracker-plugin-${feature}`;
  const Icon = pluginIcons[feature];
  const supportsRuntimeDisable = (
    TRACKER_RUNTIME_DISABLEABLE as readonly string[]
  ).includes(feature);
  const status: Status | undefined = !valid
    ? "invalid"
    : enabled !== previousEnabled
      ? enabled
        ? "pendingEnable"
        : "pendingDisable"
      : changed
        ? "modified"
        : issue;
  const hasPrivacy = Boolean(privacy && enabled);
  const open = enabled && Boolean(children);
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
              <dt className="text-muted-foreground">
                {enabled ? copy.metadata.saves : copy.metadata.adds}
              </dt>
              <dd
                data-plugin-bytes={bytes}
                className="font-medium tabular-nums"
              >
                {formatScriptSize(bytes)}
              </dd>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
              <dt className="text-muted-foreground">{copy.metadata.usage}</dt>
              <dd className="font-medium">
                {copy.usage[pluginUsage[feature]]}
              </dd>
            </div>
            {!supportsRuntimeDisable && (
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                <dt className="text-muted-foreground">
                  {copy.metadata.runtime}
                </dt>
                <dd className="font-medium">{copy.metadata.projectOnly}</dd>
              </div>
            )}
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
      {/* Stays mounted while closed: opening needs a height to grow from. */}
      <AutoResizer initial={false}>
        <AutoTransition
          initial={false}
          duration={0.2}
          transitionKey={open ? "open" : "closed"}
        >
          {open && (
            <CardContent className="border-t py-4">{children}</CardContent>
          )}
        </AutoTransition>
      </AutoResizer>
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
  const supportsRuntimeDisable = (
    TRACKER_RUNTIME_DISABLEABLE as readonly string[]
  ).includes(feature);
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
  issues = {},
  onChange,
  outboundUrlHookAvailable,
  withheldUrlsAllowed = true,
  trackingStrength,
  respectPrivacySignals = false,
  unavailable,
  locked,
  locale = DEFAULT_LOCALE,
  copy,
}: {
  value: PluginSettings;
  saved: PluginSettings;
  issues?: PluginIssues;
  onChange: (settings: PluginSettings) => void;
  outboundUrlHookAvailable?: boolean;
  /** False while path, query or referrer blocking rules are saved. */
  withheldUrlsAllowed?: boolean;
  trackingStrength: TrackingStrength;
  respectPrivacySignals?: boolean;
  unavailable: boolean;
  locked: boolean;
  locale?: Locale;
  copy: PluginsCopy;
}) {
  const [mediaKeysDraft, setMediaKeysDraft] = useState<
    Partial<Record<TrackerFeature, string>>
  >({});
  const [webMcpKeysDraft, setWebMcpKeysDraft] = useState<string>();
  const [outboundTargetsDraft, setOutboundTargetsDraft] = useState<string>();
  const [downloadDraft, setDownloadDraft] = useState<
    Partial<Record<keyof FileDownloadConfig, string>>
  >({});
  const downloadFields = Object.keys(
    DEFAULT_FILE_DOWNLOADS,
  ) as (keyof FileDownloadConfig)[];
  const [notFoundPathsDraft, setNotFoundPaths] = useState<string>();
  const lines = (text: string) =>
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  /** Keeps blank lines while typing, but not once the value changed elsewhere,
   * for example by discarding. */
  const listText = (items: readonly string[], typed?: string) =>
    typed !== undefined && lines(typed).join("\n") === items.join("\n")
      ? typed
      : items.join("\n");
  const [linkDraft, setLinkDraft] = useState<Record<string, string>>({});
  const [expandedFeature, setExpandedFeature] =
    useState<PluginCardFeature | null>(null);

  function setConfig<K extends PluginCardFeature>(
    feature: K,
    config: PluginConfig<K>,
  ) {
    onChange({ ...value, [feature]: { ...value[feature], config } });
  }
  // Includes plugins that still need settings, unlike activePlugins().
  const selection = Object.fromEntries(
    Object.values(pluginGroups)
      .flat()
      .map((feature) => {
        const { enabled, config } = value[feature];
        return [
          feature,
          enabled && Object.keys(config).length ? config : enabled,
        ];
      }),
  ) as unknown as TrackerFeatureSettings;
  const features = Object.values(pluginGroups).flat();
  const selected = features.filter((feature) => value[feature].enabled);
  const paused = (feature: PluginCardFeature) =>
    !withheldUrlsAllowed && pausedByBlockingRules(feature, selection);
  // Plan the script the way the Worker does, so the sizes are the real ones.
  const plan = planTrackerBuild({
    siteId: "",
    settings: {
      trackQueryParams: true,
      trackHash: true,
      respectPrivacySignals,
    },
    features: selection,
    euMode: trackingStrength === "weak",
    sessionWindowMs: 1,
    allowed404Paths: value.notFound.config.configuredPaths,
    pathless404: withheldUrlsAllowed,
    allowPageUrlHook: outboundUrlHookAvailable,
    allowPathlessDownloads: withheldUrlsAllowed,
  });
  const sizes = useScriptSizes(plan);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<PluginFilter>("all");
  const matchesFilter = {
    all: () => true,
    // Switching a plugin off must not take its card away.
    enabled: (feature) => value[feature].enabled || saved[feature].enabled,
    changed: (feature) => pluginChanged(feature, value, saved),
  } satisfies Record<PluginFilter, (feature: PluginCardFeature) => boolean>;
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const visible = new Set(
    features.filter((feature) => {
      const text =
        `${copy.labels[feature]} ${feature} ${copy.descriptions[feature]}`.toLowerCase();
      return (
        matchesFilter[filter](feature) &&
        words.every((word) => text.includes(word))
      );
    }),
  );

  function renderPlugin(feature: PluginCardFeature) {
    const { enabled } = value[feature];
    const issue = issues[feature];
    const valid =
      !enabled ||
      (!pluginIssue(feature, value[feature]) &&
        // No two of these may claim the same event.
        !(
          (feature === "commerce" ||
            feature === "dataLayer" ||
            feature === "customDom") &&
          hasConflictingBridgeMappings(selection)
        ));
    const privacy: Suspension | undefined =
      feature === "visitor" && trackingStrength === "weak"
        ? "privacyBlocked"
        : paused(feature)
          ? "rulesBlocked"
          : undefined;
    const cardProps = {
      feature,
      copy,
      bytes:
        enabled && !plan.features.includes(feature)
          ? 0
          : sizes?.plugins[feature],
      enabled,
      previousEnabled: saved[feature].enabled,
      changed: pluginChanged(feature, value, saved),
      issue,
      privacy,
      valid,
      locked: locked || issue === "unsupported",
      onToggle: (next: boolean) =>
        onChange({ ...value, [feature]: { ...value[feature], enabled: next } }),
      expanded: expandedFeature === feature,
      onExpand: (open: boolean) =>
        setExpandedFeature((previous) =>
          open ? feature : previous === feature ? null : previous,
        ),
    } as const;

    if (feature === "outbound") {
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
          <div className="space-y-2">
            <Label htmlFor="outbound-url-hook-targets">
              {copy.outboundUrlHook.label}
            </Label>
            <SettingsTextarea
              id="outbound-url-hook-targets"
              rows={3}
              aria-describedby="outbound-url-hook-hint"
              disabled={locked}
              value={listText(
                value.outbound.config.urlHookTargets,
                outboundTargetsDraft,
              )}
              onChange={(event) => {
                const text = event.currentTarget.value;
                setOutboundTargetsDraft(text);
                setConfig("outbound", {
                  urlHookTargets: lines(text),
                });
              }}
            />
            <div>
              <p
                id="outbound-url-hook-hint"
                className="text-xs text-muted-foreground"
              >
                {copy.outboundUrlHook.hint}
              </p>
              <AnimatedMessage>
                {!!value.outbound.config.urlHookTargets.length &&
                  !outboundUrlHookAvailable &&
                  copy.outboundUrlHook.blocked}
              </AnimatedMessage>
            </div>
          </div>
        </TrackerPluginCard>
      );
    }
    if (feature === "vitals") {
      const { sampleRate } = value.vitals.config;
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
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
              disabled={locked}
              step={1}
              value={[Math.max(1, sampleRate)]}
              aria-label={copy.sampleRate}
              onValueChange={(next) =>
                setConfig("vitals", { sampleRate: next[0] ?? 1 })
              }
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
      const { config } = value.fileSelection;
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
          <FileSelectionEditor
            rules={config.rules}
            valid={valid}
            copy={copy.ruleFields}
            onChange={(rules) => setConfig("fileSelection", { rules })}
          />
        </TrackerPluginCard>
      );
    }
    if (
      feature === "internalLinks" ||
      feature === "contactLinks" ||
      feature === "shareTracking"
    ) {
      const { config } = value[feature];
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
          {Object.entries(config).map(([field, items]: [string, string[]]) => {
            const id = feature + "-" + field;
            return (
              <div key={id} className="mt-4 space-y-2 first:mt-0">
                <Label htmlFor={id}>
                  {copy.linkFields[field as keyof typeof copy.linkFields]}
                </Label>
                <SettingsTextarea
                  id={id}
                  rows={3}
                  disabled={locked}
                  value={listText(items, linkDraft[id])}
                  onChange={(event) => {
                    const text = event.currentTarget.value;
                    setLinkDraft((d) => ({ ...d, [id]: text }));
                    setConfig(feature, {
                      ...config,
                      [field]: lines(text),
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
      const { config: downloads } = value.fileDownloads;
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
          {downloadFields.map((field) => {
            const id = "site-settings-downloads-" + field;
            return (
              <div className="space-y-2" key={field}>
                <Label htmlFor={id}>{copy.downloadFields[field]}</Label>
                <SettingsTextarea
                  id={id}
                  rows={3}
                  disabled={locked}
                  value={listText(downloads[field], downloadDraft[field])}
                  onChange={(event) => {
                    const text = event.currentTarget.value;
                    setDownloadDraft((previous) => ({
                      ...previous,
                      [field]: text,
                    }));
                    setConfig("fileDownloads", {
                      ...downloads,
                      [field]: lines(text),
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
      const { config } = value[feature];
      const textId = "site-settings-media-keys-" + feature;
      const fields = copy.htmlMediaFields;
      const update = (changes: Partial<typeof config>) =>
        setConfig(feature, { ...config, ...changes });
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
          <div className="grid gap-3">
            <Label htmlFor={textId}>{fields.mediaKeys}</Label>
            <SettingsTextarea
              id={textId}
              rows={3}
              placeholder="intro_video"
              aria-describedby={textId + "-hint"}
              value={listText(config.mediaKeys, mediaKeysDraft[feature])}
              onChange={(e) => {
                const text = e.currentTarget.value;
                setMediaKeysDraft((prev) => ({ ...prev, [feature]: text }));
                update({
                  mediaKeys: lines(text),
                });
              }}
            />
            <p id={textId + "-hint"} className="text-xs text-muted-foreground">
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
                            ? [...config.milestones, step].sort((a, b) => a - b)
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
        </TrackerPluginCard>
      );
    }
    if (feature === "siteSearch") {
      const cfg = value.siteSearch.config;
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
          <SiteSearchEditor
            value={cfg}
            valid={valid}
            labels={copy.siteSearchFields}
            copy={copy.ruleFields}
            onChange={(siteSearch) => setConfig("siteSearch", siteSearch)}
          />
        </TrackerPluginCard>
      );
    }
    if (feature === "cmp") {
      const c = value.cmp.config;
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
          <div className="grid gap-3">
            <Label htmlFor="cmp-category">{copy.cmpFields.category}</Label>
            <Input
              id="cmp-category"
              value={c.category}
              onChange={(e) =>
                setConfig("cmp", { ...c, category: e.currentTarget.value })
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
                setConfig("cmp", {
                  ...c,
                  timeoutMs: Number(e.currentTarget.value),
                })
              }
            />
          </div>
        </TrackerPluginCard>
      );
    }
    if (feature === "dataLayer") {
      const cfg = value.dataLayer.config;
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
          <MappingEditor
            value={cfg}
            valid={valid}
            copy={copy.ruleFields}
            onChange={(dataLayer) => setConfig("dataLayer", dataLayer)}
          />
        </TrackerPluginCard>
      );
    }
    if (feature === "customDom") {
      const cfg = value.customDom.config;
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
          <MappingEditor
            dom
            value={cfg}
            valid={valid}
            copy={copy.ruleFields}
            onChange={(customDom) => setConfig("customDom", customDom)}
          />
        </TrackerPluginCard>
      );
    }
    if (feature === "commerce") {
      const cfg = value.commerce.config;
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
          <CommerceEditor
            value={cfg}
            valid={valid}
            copy={copy.ruleFields}
            onChange={(commerce) => setConfig("commerce", commerce)}
          />
        </TrackerPluginCard>
      );
    }
    if (feature === "webMcp") {
      const cfg = value.webMcp.config;
      const fields = copy.webMcpFields;
      const keyId = "site-settings-webmcp-keys";
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
          <div className="grid gap-3">
            <Label htmlFor={keyId}>{fields.toolKeys}</Label>
            <SettingsTextarea
              id={keyId}
              rows={3}
              value={listText(cfg.toolKeys, webMcpKeysDraft)}
              aria-describedby={keyId + "-hint"}
              placeholder="search_docs"
              onChange={(e) => {
                const text = e.currentTarget.value;
                setWebMcpKeysDraft(text);
                setConfig("webMcp", {
                  ...cfg,
                  toolKeys: lines(text),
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
                      setConfig("webMcp", {
                        ...cfg,
                        [key]: e.currentTarget.valueAsNumber,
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
                  setConfig("webMcp", { ...cfg, recordErrors })
                }
              />
            </div>
          </div>
        </TrackerPluginCard>
      );
    }
    if (feature === "anchorNavigation") {
      const cfg = value.anchorNavigation.config;
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
          <AnchorEditor
            value={cfg}
            valid={valid}
            copy={copy.ruleFields}
            onChange={(anchorNavigation) =>
              setConfig("anchorNavigation", anchorNavigation)
            }
          />
        </TrackerPluginCard>
      );
    }
    if (feature === "uiInteraction") {
      const cfg = value.uiInteraction.config;
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
          <UiEditor
            value={cfg}
            valid={valid}
            copy={copy.ruleFields}
            onChange={(uiInteraction) =>
              setConfig("uiInteraction", uiInteraction)
            }
          />
        </TrackerPluginCard>
      );
    }
    if (feature === "elementClick" || feature === "elementImpression") {
      const { markers } = value[feature].config;
      const detail = value.elementImpression.config;
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
          <div className="grid gap-4">
            <ElementEditor
              markers={markers}
              valid={valid}
              copy={copy.ruleFields}
              onChange={(next) =>
                feature === "elementClick"
                  ? setConfig(feature, { markers: next })
                  : setConfig(feature, { ...detail, markers: next })
              }
            />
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
                        setConfig("elementImpression", {
                          ...detail,
                          [field]: e.currentTarget.valueAsNumber,
                        })
                      }
                    />
                  </Label>
                ))}
              </div>
            )}
          </div>
        </TrackerPluginCard>
      );
    }
    if (
      feature === "formInteraction" ||
      feature === "clipboard" ||
      feature === "formField"
    ) {
      const { config: cfg } = value[feature];
      const triggersMissing = cfg.startOn?.length === 0;
      const update = (rules: typeof cfg.rules) =>
        setConfig(feature, { ...cfg, rules });
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
          <div className="space-y-4">
            {feature === "formField" ? (
              <FormFieldEditor
                rules={cfg.rules}
                valid={valid}
                copy={copy.ruleFields}
                onChange={update}
              />
            ) : (
              <BindingEditor
                kind={feature === "clipboard" ? "copy" : "form"}
                rules={cfg.rules}
                valid={valid || triggersMissing}
                copy={copy.ruleFields}
                onChange={update}
              />
            )}
            {feature === "formInteraction" && (
              <fieldset className="space-y-3">
                <legend className="mb-3 text-xs">{copy.bindingTriggers}</legend>
                {(["input", "change", "focus"] as const).map((trigger) => {
                  const current = cfg.startOn ?? ["input", "change"];
                  return (
                    <SwitchField
                      key={trigger}
                      label={copy.bindingTriggerOptions[trigger]}
                      checked={current.includes(trigger)}
                      onCheckedChange={(checked) =>
                        setConfig("formInteraction", {
                          ...cfg,
                          startOn: checked
                            ? [...current, trigger]
                            : current.filter((item) => item !== trigger),
                        })
                      }
                    />
                  );
                })}
                <AnimatedMessage error>
                  {triggersMissing && copy.ruleFields.emptyTriggers}
                </AnimatedMessage>
              </fieldset>
            )}
          </div>
        </TrackerPluginCard>
      );
    }
    if (feature === "printTracking" || feature === "networkConnectivity") {
      const copyFields = copy.privacyObservationFields;
      const print = value.printTracking.config,
        network = value.networkConnectivity.config;
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
          {feature === "printTracking" && (
            <div className="space-y-3">
              <Label className="grid gap-2">
                {copyFields.contentKeys}
                <Input
                  value={print.contentKeys.join(",")}
                  onChange={(e) =>
                    setConfig("printTracking", {
                      ...print,
                      contentKeys: e.currentTarget.value
                        .split(",")
                        .map((k) => k.trim()),
                    })
                  }
                  onBlur={() =>
                    setConfig("printTracking", {
                      ...print,
                      contentKeys: print.contentKeys.filter(Boolean),
                    })
                  }
                />
              </Label>
              <SwitchField
                label={copyFields.recordClose}
                checked={print.recordClose}
                onCheckedChange={(checked) =>
                  setConfig("printTracking", {
                    ...print,
                    recordClose: checked,
                  })
                }
              />
            </div>
          )}
          {feature === "networkConnectivity" && (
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
                    setConfig("networkConnectivity", {
                      ...network,
                      debounceMs: e.currentTarget.valueAsNumber,
                    })
                  }
                />
              </Label>
              <SwitchField
                label={copyFields.coarseHints}
                checked={network.coarseHints}
                onCheckedChange={(checked) =>
                  setConfig("networkConnectivity", {
                    ...network,
                    coarseHints: checked,
                  })
                }
              />
            </div>
          )}
        </TrackerPluginCard>
      );
    }
    if (feature === "engagement") {
      const cfg = value.engagement.config,
        fields = copy.engagementFields;
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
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
                    setConfig("engagement", {
                      ...cfg,
                      [field]: e.currentTarget.valueAsNumber,
                    })
                  }
                />
              </Label>
            ))}
            <SwitchField
              label={fields.grace}
              checked={cfg.initialActivity === "grace"}
              onCheckedChange={(checked) =>
                setConfig("engagement", {
                  ...cfg,
                  initialActivity: checked ? "grace" : "require_activity",
                })
              }
            />
            {(["pointer", "keyboard"] as const).map((signal) => (
              <SwitchField
                key={signal}
                label={fields[signal]}
                checked={cfg.signals.includes(signal)}
                onCheckedChange={(checked) =>
                  setConfig("engagement", {
                    ...cfg,
                    signals: checked
                      ? [...cfg.signals, signal]
                      : cfg.signals.filter((v) => v !== signal),
                  })
                }
              />
            ))}
          </div>
        </TrackerPluginCard>
      );
    }
    if (feature === "notFound") {
      const fieldId = "site-settings-not-found-paths";
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
          <div className="space-y-2">
            <Label htmlFor={fieldId}>{copy.notFoundPaths}</Label>
            <SettingsTextarea
              id={fieldId}
              rows={3}
              value={listText(
                value.notFound.config.configuredPaths,
                notFoundPathsDraft,
              )}
              placeholder="/404"
              aria-invalid={!valid}
              aria-describedby={fieldId + "-hint"}
              onChange={(event) => {
                const text = event.currentTarget.value;
                setNotFoundPaths(text);
                setConfig("notFound", {
                  configuredPaths: lines(text),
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
      const { config } = value[feature];
      return (
        <TrackerPluginCard key={feature} {...cardProps}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {Object.entries(config).map(([key, current]) => (
              <Label className="grid gap-2" key={key}>
                {copy.fields[key as DeliveryField]}
                <Input
                  type="number"
                  step={1}
                  value={Number.isNaN(current) ? "" : current}
                  onChange={(event) =>
                    setConfig(feature, {
                      ...config,
                      [key]: event.currentTarget.valueAsNumber,
                    })
                  }
                />
              </Label>
            ))}
          </div>
        </TrackerPluginCard>
      );
    }
    return <TrackerPluginCard key={feature} {...cardProps} />;
  }

  if (unavailable)
    return (
      <Card className="lg:col-span-2">
        <CardContent>
          <p className="text-muted-foreground">{copy.unavailable}</p>
        </CardContent>
      </Card>
    );

  return (
    <div className="space-y-8 lg:col-span-2">
      <Card>
        <CardContent
          data-plugin-total={sizes?.compressed}
          className="flex flex-wrap items-center justify-between gap-x-8 gap-y-4"
        >
          <div className="flex flex-wrap items-start gap-x-8 gap-y-3">
            {[
              {
                label: copy.selectedCount,
                value: selected.length.toLocaleString(intlLocale(locale)),
                unit: `/ ${features.length}`,
              },
              {
                label: copy.selectedSize,
                value: sizes
                  ? copy.compressedSize.replace(
                      "{size}",
                      formatScriptSize(sizes.compressed),
                    )
                  : "—",
                unit:
                  sizes &&
                  copy.uncompressedSize.replace(
                    "{size}",
                    formatScriptSize(sizes.raw),
                  ),
              },
            ].map((item) => (
              <div key={item.label} className="space-y-1">
                <p className="text-xs text-muted-foreground">{item.label}</p>
                <p className="text-xl font-semibold tabular-nums leading-tight">
                  <AutoTransition
                    as="span"
                    initial={false}
                    transitionKey={item.value}
                    duration={0.14}
                    type="fade"
                    className="inline-block"
                  >
                    {item.value}
                  </AutoTransition>{" "}
                  <span className="text-sm font-normal text-muted-foreground">
                    {item.unit}
                  </span>
                </p>
              </div>
            ))}
          </div>
          <div className="flex w-full flex-wrap items-center gap-2 lg:w-auto">
            <Tabs
              value={filter}
              onValueChange={(next) => setFilter(next as PluginFilter)}
            >
              <TabsList aria-label={copy.filters.label}>
                {pluginFilters.map((name) => (
                  <TabsTrigger key={name} value={name} className="px-2.5">
                    {copy.filters[name]}
                    <span className="tabular-nums text-muted-foreground">
                      {features.filter(matchesFilter[name]).length}
                    </span>
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            <div className="relative min-w-48 flex-1 lg:w-64 lg:flex-none">
              <RiSearchLine className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                type="search"
                className="pl-8"
                aria-label={copy.filters.search}
                placeholder={copy.filters.search}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
          </div>
          <p
            data-plugin-size-hint
            className="w-full text-xs text-muted-foreground"
          >
            {copy.sizeHint}
          </p>
        </CardContent>
      </Card>
      {/* Hidden cards stay mounted, so unfinished edits are not lost. */}
      <fieldset
        disabled={locked}
        className="min-w-0 space-y-8"
        data-plugin-grid
      >
        {Object.entries(pluginGroups).map(([group, groupFeatures]) => (
          <section
            key={group}
            aria-labelledby={`tracker-plugin-group-${group}`}
            data-plugin-group={group}
            hidden={!groupFeatures.some((feature) => visible.has(feature))}
            className="space-y-3"
          >
            <h3
              id={`tracker-plugin-group-${group}`}
              className="text-sm font-medium"
            >
              {copy.groups[group as keyof typeof pluginGroups]}
            </h3>
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {groupFeatures.map((feature) => (
                <div
                  key={feature}
                  hidden={!visible.has(feature)}
                  className="min-w-0"
                >
                  {renderPlugin(feature)}
                </div>
              ))}
            </div>
          </section>
        ))}
      </fieldset>
      <p role="status" className="text-center text-sm text-muted-foreground">
        {visible.size === 0 && copy.filters.empty}
      </p>
    </div>
  );
}
