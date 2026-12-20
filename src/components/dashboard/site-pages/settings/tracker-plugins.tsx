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
  RiRouteLine,
  RiSave3Line,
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
  DEFAULT_FILE_DOWNLOADS,
  isFileDownloadConfig,
} from "@/lib/events/file-download";
import type { TrackingStrength } from "@/lib/site-settings";
import {
  DEFAULT_DEFERRED,
  DEFAULT_QUEUE,
  isTrackerFeatureSettings,
  type TrackerFeatureSettings,
} from "@/lib/tracker-settings";
import type { FileDownloadConfig } from "@/tracker/next/config";
import {
  TRACKER_RUNTIME_DISABLEABLE,
  type TrackerFeature,
} from "@/tracker/next/config";
import { TRACKER_PLUGIN_BYTES } from "@/tracker/next/plugin-sizes.generated";

type PluginCardFeature = TrackerFeature;

const pluginIcons = {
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
  webMcp: RiTerminalBoxLine,
  elementClick: RiFocus3Line,
  elementImpression: RiEyeLine,
  formInteraction: RiSurveyLine,
  clipboard: RiClipboardLine,
  vitals: RiSpeedUpLine,
  debug: RiBugLine,
  deferred: RiTimeLine,
  queue: RiStackLine,
} satisfies Record<PluginCardFeature, typeof RiBugLine>;

const pluginGroups = {
  collection: ["visitor", "hints", "pageview", "spa"],
  events: [
    "lifecycle",
    "click",
    "form",
    "outbound",
    "notFound",
    "fileDownloads",
    "webMcp",
    "elementClick",
    "elementImpression",
    "formInteraction",
    "clipboard",
  ],
  performance: ["vitals", "debug"],
  advanced: ["deferred", "queue"],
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
  fileDownloads: "automatic",
  webMcp: "onDemand",
  elementClick: "declarative",
  elementImpression: "declarative",
  formInteraction: "declarative",
  clipboard: "declarative",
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
  fileDownloads: {
    source:
      '<a download data-insightflare-file-key="handbook" href="/docs/manual.pdf">PDF</a>',
    language: "html",
  },
  webMcp: {
    source:
      'const finish = window.insightflare?.beginWebMcpCall?.("search_docs");\ntry {\n  const result = await searchDocs(input);\n  finish?.("success");\n  return result;\n} catch (error) {\n  finish?.("failure");\n  throw error;\n}',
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
type Status = "pendingEnable" | "pendingDisable" | "modified" | "invalid";
type PluginsCopy = {
  labels: Record<PluginCardFeature, string>;
  descriptions: Record<PluginCardFeature, string>;
  groups: Record<keyof typeof pluginGroups, string>;
  status: Record<Status | "privacyBlocked", string>;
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
  bindingTriggers: string;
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
  privacy?: "privacyBlocked";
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
  onChange,
  outbound,
  savedOutbound,
  onOutboundChange,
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
  const deferredDraft = useRef<typeof value.deferred>(false);
  const queueDraft = useRef<typeof value.queue>(false);
  const webMcpDraft = useRef<typeof value.webMcp>(false);
  const [webMcpKeysDraft, setWebMcpKeysDraft] = useState<string>();
  const positiveSampleRate = useRef(100);
  const [downloadDraft, setDownloadDraft] = useState<
    Partial<Record<keyof FileDownloadConfig, string>>
  >({});
  const downloads =
    typeof value.fileDownloads === "object"
      ? value.fileDownloads
      : DEFAULT_FILE_DOWNLOADS;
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
  const [ruleDraft, setRuleDraft] = useState<
    Partial<Record<"elementClick" | "elementImpression", string>>
  >({});
  const [bindingDrafts, setBindingDrafts] = useState<
    Partial<Record<"formInteraction" | "clipboard", string>>
  >({});
  const [notFoundPathsDraft, setNotFoundPaths] = useState<string>();
  const notFoundPaths =
    notFoundPathsDraft ??
    (typeof value.notFound === "object"
      ? value.notFound.configuredPaths.join("\n")
      : "");
  function configured404Paths(text: string) {
    return text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }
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
  const bytes = selected.reduce(
    (sum, feature) => sum + TRACKER_PLUGIN_BYTES[feature],
    0,
  );
  const changes = features.filter((feature) =>
    isChanged(pluginValue(feature, false), pluginValue(feature, true)),
  ).length;
  const valid = isTrackerFeatureSettings(value);

  function renderPlugin(feature: PluginCardFeature) {
    const current = pluginValue(feature, false);
    const previous = pluginValue(feature, true);
    const enabled = Boolean(current);
    const privacy =
      feature === "visitor" && trackingStrength === "weak"
        ? "privacyBlocked"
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
        />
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
    if (feature === "elementClick" || feature === "elementImpression") {
      const current = value[feature];
      const detail = value.elementImpression || {
        markers: [],
        threshold: 50,
        minVisibleMs: 1000,
        maxObserved: 100,
      };
      const text =
        ruleDraft[feature] ??
        (current
          ? current.markers
              .map((m) =>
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
    if (feature === "formInteraction" || feature === "clipboard") {
      const cfg = value[feature] || { rules: [] };
      const text =
        bindingDrafts[feature] ??
        cfg.rules
          .map((r) => [r.key, r.type, r.selector].filter(Boolean).join(" "))
          .join("\n");
      const id = "site-settings-binding-" + feature;
      function parse(text: string) {
        return text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const [key, ...parts] = line.split(/\s+/);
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
              {copy.bindingRulesHint}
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
                    {t}
                  </label>
                ))}
              </fieldset>
            )}
          </div>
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
