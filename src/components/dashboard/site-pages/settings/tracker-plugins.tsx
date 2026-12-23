import type { ReactNode } from "react";
import { useRef, useState } from "react";
import { trackerFragmentKeys } from "@insightflare/sdk-browser/assemble";
import { TRACKER_FRAGMENT_BYTES } from "@insightflare/sdk-browser/plugin-sizes.generated";
import { validAnchor, validUi } from "@insightflare/sdk-config/anchor-ui";
import type { CommerceConfig } from "@insightflare/sdk-config/commerce-bridge";
import type { ElementMarker } from "@insightflare/sdk-config/element-observations";
import { DEFAULT_ENGAGEMENT } from "@insightflare/sdk-config/engagement";
import type { FileDownloadConfig } from "@insightflare/sdk-config/file-download";
import {
  DEFAULT_FILE_DOWNLOADS,
  isFileDownloadConfig,
} from "@insightflare/sdk-config/file-download";
import { isFileSelectionSetting } from "@insightflare/sdk-config/file-selection";
import { validOutboundUrlTargets } from "@insightflare/sdk-config/outbound-url-hook";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import { TRACKER_RUNTIME_DISABLEABLE } from "@insightflare/sdk-config/plugins";
import {
  DEFAULT_NETWORK,
  DEFAULT_PRINT,
} from "@insightflare/sdk-config/print-network";
import type { TrackerFeatureSettings } from "@insightflare/sdk-config/settings";
import {
  DEFAULT_CMP,
  DEFAULT_DEFERRED,
  DEFAULT_QUEUE,
  hasConflictingBridgeMappings,
  isTrackerFeatureSettings,
  pausedByBlockingRules,
  planTrackerBuild,
} from "@insightflare/sdk-config/settings";
import { isSiteSearchConfig } from "@insightflare/sdk-config/site-search";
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
import type { TrackingStrength } from "@/lib/site-settings";

import { AnimatedMessage } from "./animated-message";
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

import {
  defaultLinkSettings,
  validLinkSettings,
} from "@insightflare/sdk-config/link-observations";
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
type Status = "pendingEnable" | "pendingDisable" | "modified" | "invalid";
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

function isChanged(value: unknown, saved: unknown) {
  return JSON.stringify(value) !== JSON.stringify(saved);
}

function TrackerPluginCard({
  feature,
  copy,
  bytes,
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
  /** What it adds to the script next to the other selected plugins. */
  bytes: number;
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
        : undefined;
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
                {bytes.toLocaleString()} B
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
  respectPrivacySignals = false,
  unavailable,
  locked,
  copy,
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
  respectPrivacySignals?: boolean;
  unavailable: boolean;
  locked: boolean;
  copy: PluginsCopy;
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
  const deferredDraft = useRef<typeof value.deferred>(false);
  const queueDraft = useRef<typeof value.queue>(false);
  type MediaCard = "htmlMedia" | "youtube" | "vimeo";
  const mediaDraft = useRef<Partial<Record<MediaCard, typeof value.htmlMedia>>>(
    {},
  );
  const [mediaKeysDraft, setMediaKeysDraft] = useState<
    Partial<Record<MediaCard, string>>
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
  // Plan the script the way the Worker does, so the sizes are the real ones.
  const plan = planTrackerBuild({
    siteId: "",
    collectToken: "",
    settings: {
      trackQueryParams: true,
      trackHash: true,
      respectPrivacySignals,
      autoTrackOutboundLinks: outbound,
      performanceSampleRate: sampleRate,
    },
    features: value,
    euMode: trackingStrength === "weak",
    sessionWindowMs: 1,
    ...(typeof value.notFound === "object"
      ? { allowed404Paths: value.notFound.configuredPaths }
      : {}),
    pathless404: withheldUrlsAllowed,
    allowPageUrlHook: outboundUrlHookAvailable,
    allowPathlessDownloads: withheldUrlsAllowed,
  });
  const scriptBytes = (names: readonly PluginCardFeature[]) =>
    trackerFragmentKeys(names, plan.config).reduce(
      (sum, key) => sum + TRACKER_FRAGMENT_BYTES[key],
      0,
    );
  const bytes = scriptBytes(plan.features);
  /** Shared code only counts if no other selected plugin already needs it. */
  function addedBytes(feature: PluginCardFeature) {
    const others = plan.features.filter((name) => name !== feature);
    return scriptBytes([...others, feature]) - scriptBytes(others);
  }
  const outboundTargetsChanged = isChanged(
    value.outboundUrlHookTargets,
    saved.outboundUrlHookTargets,
  );
  /** Its own settings are complete and no other plugin claims the same event. */
  function bridgeValid<K extends "commerce" | "dataLayer" | "customDom">(
    key: K,
    config: Exclude<TrackerFeatureSettings[K], undefined>,
  ) {
    const { commerce, dataLayer, customDom } = value;
    return (
      isTrackerFeatureSettings({
        ...saved,
        commerce: false,
        dataLayer: false,
        customDom: false,
        [key]: config,
      }) && !hasConflictingBridgeMappings({ commerce, dataLayer, customDom })
    );
  }

  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<PluginFilter>("all");
  const matchesFilter = {
    all: () => true,
    // Switching a plugin off must not take its card away.
    enabled: (feature) =>
      Boolean(pluginValue(feature, false) || pluginValue(feature, true)),
    changed: (feature) =>
      isChanged(pluginValue(feature, false), pluginValue(feature, true)) ||
      (feature === "outbound" && outboundTargetsChanged),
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
      bytes:
        enabled && !plan.features.includes(feature) ? 0 : addedBytes(feature),
      enabled,
      previousEnabled: Boolean(previous),
      changed: isChanged(current, previous),
      privacy,
      valid: true,
      locked: locked,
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
            <SettingsTextarea
              id="outbound-url-hook-targets"
              rows={3}
              aria-describedby="outbound-url-hook-hint"
              disabled={locked}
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
            <div>
              <p
                id="outbound-url-hook-hint"
                className="text-xs text-muted-foreground"
              >
                {copy.outboundUrlHook.hint}
              </p>
              <AnimatedMessage>
                {!!value.outboundUrlHookTargets?.length &&
                  !outboundUrlHookAvailable &&
                  copy.outboundUrlHook.blocked}
              </AnimatedMessage>
            </div>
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
              disabled={locked}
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
      const valid = !enabled || isFileSelectionSetting(config);
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={valid}
          onToggle={(checked) =>
            onChange({ ...value, fileSelection: checked ? config : false })
          }
        >
          <FileSelectionEditor
            rules={config.rules}
            valid={valid}
            copy={copy.ruleFields}
            onChange={(rules) =>
              onChange({ ...value, fileSelection: { rules } })
            }
          />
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
                <SettingsTextarea
                  id={id}
                  rows={3}
                  disabled={locked}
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
                <SettingsTextarea
                  id={id}
                  rows={3}
                  disabled={locked}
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
              <SettingsTextarea
                id={textId}
                rows={3}
                placeholder="intro_video"
                aria-describedby={textId + "-hint"}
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
      const valid = !cfg || isSiteSearchConfig(cfg);
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={valid}
          onToggle={(checked) =>
            onChange({
              ...value,
              siteSearch: checked
                ? (remembered("siteSearch") ?? {
                    searchKeys: [],
                    routes: [],
                    terms: [],
                  })
                : false,
            })
          }
        >
          {cfg && (
            <SiteSearchEditor
              value={cfg}
              valid={valid}
              labels={copy.siteSearchFields}
              copy={copy.ruleFields}
              onChange={(siteSearch) => onChange({ ...value, siteSearch })}
            />
          )}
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
          valid={!cfg || bridgeValid("dataLayer", cfg)}
          onToggle={(checked) => {
            onChange({
              ...value,
              dataLayer: checked ? (remembered("dataLayer") ?? example) : false,
            });
          }}
        >
          {cfg && (
            <MappingEditor
              value={cfg}
              valid={bridgeValid("dataLayer", cfg)}
              copy={copy.ruleFields}
              onChange={(dataLayer) => onChange({ ...value, dataLayer })}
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
          valid={!cfg || bridgeValid("customDom", cfg)}
          onToggle={(checked) => {
            onChange({
              ...value,
              customDom: checked ? (remembered("customDom") ?? example) : false,
            });
          }}
        >
          {cfg && (
            <MappingEditor
              dom
              value={cfg}
              valid={bridgeValid("customDom", cfg)}
              copy={copy.ruleFields}
              onChange={(customDom) => onChange({ ...value, customDom })}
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
          valid={!cfg || bridgeValid("commerce", cfg)}
          onToggle={(checked) => {
            onChange({
              ...value,
              commerce: checked ? (remembered("commerce") ?? example) : false,
            });
          }}
        >
          {cfg && (
            <CommerceEditor
              value={cfg}
              valid={bridgeValid("commerce", cfg)}
              copy={copy.ruleFields}
              onChange={(commerce) => onChange({ ...value, commerce })}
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
              <SettingsTextarea
                id={keyId}
                rows={3}
                value={webMcpKeysDraft ?? cfg.toolKeys.join("\n")}
                aria-describedby={keyId + "-hint"}
                placeholder="search_docs"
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
    if (feature === "anchorNavigation") {
      const cfg = value.anchorNavigation;
      const valid = !cfg || validAnchor(cfg);
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={valid}
          onToggle={(checked) =>
            onChange({
              ...value,
              anchorNavigation: checked
                ? (remembered("anchorNavigation") ?? {
                    markers: [{ key: "configuration" }],
                    allowApp: false,
                    maxPerMinute: 20,
                  })
                : false,
            })
          }
        >
          {cfg && (
            <AnchorEditor
              value={cfg}
              valid={valid}
              copy={copy.ruleFields}
              onChange={(anchorNavigation) =>
                onChange({ ...value, anchorNavigation })
              }
            />
          )}
        </TrackerPluginCard>
      );
    }
    if (feature === "uiInteraction") {
      const cfg = value.uiInteraction;
      const valid = !cfg || validUi(cfg);
      return (
        <TrackerPluginCard
          key={feature}
          {...cardProps}
          valid={valid}
          onToggle={(checked) =>
            onChange({
              ...value,
              uiInteraction: checked
                ? (remembered("uiInteraction") ?? {
                    components: [
                      {
                        key: "faq",
                        type: "accordion",
                        actions: ["expand", "collapse"],
                        options: [],
                        maxPerMinute: 20,
                      },
                    ],
                  })
                : false,
            })
          }
        >
          {cfg && (
            <UiEditor
              value={cfg}
              valid={valid}
              copy={copy.ruleFields}
              onChange={(uiInteraction) =>
                onChange({ ...value, uiInteraction })
              }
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
      const apply = (markers: ElementMarker[]) =>
        onChange({
          ...value,
          [feature]:
            feature === "elementClick" ? { markers } : { ...detail, markers },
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
            on
              ? apply(remembered(feature)?.markers ?? [])
              : onChange({ ...value, [feature]: false })
          }
        >
          {current && (
            <div className="grid gap-4">
              <ElementEditor
                markers={current.markers}
                valid={valid}
                copy={copy.ruleFields}
                onChange={apply}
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
      const triggersMissing = cfg.startOn?.length === 0;
      const update = (rules: typeof cfg.rules) =>
        onChange({ ...value, [feature]: { ...cfg, rules } });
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
              [feature]: checked ? cfg : false,
            })
          }
        >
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
                        onChange({
                          ...value,
                          formInteraction: {
                            ...cfg,
                            startOn: checked
                              ? [...current, trigger]
                              : current.filter((item) => item !== trigger),
                          },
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
              <SwitchField
                label={copyFields.recordClose}
                checked={print.recordClose}
                onCheckedChange={(checked) =>
                  onChange({
                    ...value,
                    printTracking: {
                      ...print,
                      recordClose: checked,
                    },
                  })
                }
              />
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
              <SwitchField
                label={copyFields.coarseHints}
                checked={network.coarseHints}
                onCheckedChange={(checked) =>
                  onChange({
                    ...value,
                    networkConnectivity: {
                      ...network,
                      coarseHints: checked,
                    },
                  })
                }
              />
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
              <SwitchField
                label={fields.grace}
                checked={cfg.initialActivity === "grace"}
                onCheckedChange={(checked) =>
                  onChange({
                    ...value,
                    engagement: {
                      ...cfg,
                      initialActivity: checked ? "grace" : "require_activity",
                    },
                  })
                }
              />
              {(["pointer", "keyboard"] as const).map((signal) => (
                <SwitchField
                  key={signal}
                  label={fields[signal]}
                  checked={cfg.signals.includes(signal)}
                  onCheckedChange={(checked) =>
                    onChange({
                      ...value,
                      engagement: {
                        ...cfg,
                        signals: checked
                          ? [...cfg.signals, signal]
                          : cfg.signals.filter((v) => v !== signal),
                      },
                    })
                  }
                />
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
            <SettingsTextarea
              id={fieldId}
              rows={3}
              value={notFoundPaths}
              placeholder="/404"
              aria-invalid={!pathsValid}
              aria-describedby={fieldId + "-hint"}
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
          data-plugin-total={bytes}
          className="flex flex-wrap items-center justify-between gap-x-8 gap-y-4"
        >
          <div className="flex flex-wrap items-start gap-x-8 gap-y-3">
            {[
              {
                label: copy.selectedCount,
                value: selected.length,
                unit: `/ ${features.length}`,
              },
              { label: copy.selectedSize, value: bytes, unit: "B" },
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
                    {item.value.toLocaleString()}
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
