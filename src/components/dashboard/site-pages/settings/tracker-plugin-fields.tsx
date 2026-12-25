import { useId } from "react";
import {
  hostname,
  list,
  path,
  pattern,
  selector,
} from "@insightflare/sdk-config/config-checks";
import { fieldName } from "@insightflare/sdk-config/form-plugins";
import { layerName } from "@insightflare/sdk-config/layer-plugins";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import { validSearchParams } from "@insightflare/sdk-config/site-search";
import {
  CONTACT_CHANNELS,
  SHARE_CHANNELS,
} from "@insightflare/sdk-core/link-events";
import { MEDIA_TYPES } from "@insightflare/sdk-core/media";
import { Checkbox } from "@insightflare/ui/checkbox";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";

import type { AppMessages } from "@/lib/i18n/messages";

import { AnimatedMessage } from "./animated-message";
import {
  DraftInput,
  EditorField,
  joinList,
  splitList,
  SwitchField,
} from "./tracker-rule-editors";

export type PluginFieldsCopy =
  AppMessages["siteSettings"]["plugins"]["pluginFields"];

type FieldText = Exclude<keyof PluginFieldsCopy, "options" | "invalid">;

type Field = { label: FieldText; hint?: FieldText } & (
  | { kind: "switch" }
  | { kind: "number"; min: number; max: number }
  | { kind: "text"; placeholder: string; valid: (value: unknown) => boolean }
  | {
      kind: "list";
      placeholder: string;
      valid: (value: unknown) => boolean;
      parse?: (text: string) => string[];
    }
  | {
      kind: "choices";
      options: readonly (keyof PluginFieldsCopy["options"])[];
    }
);

const text = { label: "recordText", kind: "switch" } as const;
const paths = {
  label: "excludePaths",
  hint: "excludePathsHint",
  kind: "list",
  placeholder: "/admin/",
  valid: list(path),
} as const;

/** The settings of plugins that work without any, in the order shown. */
const PLUGIN_FIELDS = {
  outbound: { recordText: text },
  internalLinks: {
    recordText: text,
    hosts: {
      label: "hosts",
      kind: "list",
      placeholder: "shop.example.com",
      valid: list(hostname),
    },
    excludePaths: paths,
  },
  fileDownloads: {
    extensions: {
      label: "extensions",
      kind: "list",
      placeholder: "pdf, zip",
      valid: list(pattern(/^[a-z0-9]{1,12}$/), 64),
      parse: (input) =>
        splitList(input).map((item) => item.toLowerCase().replace(/^\./, "")),
    },
    excludePaths: {
      ...paths,
      label: "excludeFiles",
      placeholder: "/internal/",
    },
  },
  contactLinks: {
    channels: {
      label: "contactChannels",
      kind: "choices",
      options: CONTACT_CHANNELS,
    },
  },
  shareTracking: {
    channels: {
      label: "shareChannels",
      kind: "choices",
      options: SHARE_CHANNELS,
    },
  },
  anchorNavigation: { recordText: text },
  elementClick: {
    recordText: text,
    selectors: {
      label: "clickSelectors",
      hint: "selectorsHint",
      kind: "list",
      placeholder: ".card, #plans",
      valid: list(selector),
    },
  },
  elementImpression: {
    selectors: {
      label: "impressionSelectors",
      hint: "selectorsHint",
      kind: "list",
      placeholder: ".pricing-card",
      valid: list(selector),
    },
    threshold: { label: "threshold", kind: "number", min: 1, max: 100 },
    minVisibleMs: {
      label: "minVisibleMs",
      kind: "number",
      min: 100,
      max: 10000,
    },
  },
  uiInteraction: { recordText: { label: "componentText", kind: "switch" } },
  clipboard: { recordText: { label: "copiedText", kind: "switch" } },
  formField: {
    excludeFields: {
      label: "excludeFields",
      hint: "excludeFieldsHint",
      kind: "list",
      placeholder: "comment, topic",
      valid: list(fieldName),
    },
  },
  fileSelection: { recordSize: { label: "recordSize", kind: "switch" } },
  networkConnectivity: {
    minOfflineMs: {
      label: "minOfflineMs",
      kind: "number",
      min: 0,
      max: 600000,
    },
  },
  htmlMedia: {
    types: { label: "mediaTypes", kind: "choices", options: MEDIA_TYPES },
  },
  commerce: {
    recordValue: { label: "recordValue", kind: "switch" },
    layerName: {
      label: "layerName",
      kind: "text",
      placeholder: "dataLayer",
      valid: layerName,
    },
  },
  engagement: {
    idleTimeoutMs: {
      label: "idleTimeoutMs",
      kind: "number",
      min: 5000,
      max: 120000,
    },
    minSegmentMs: {
      label: "minSegmentMs",
      kind: "number",
      min: 100,
      max: 30000,
    },
  },
  notFound: {
    paths: {
      label: "notFoundPaths",
      hint: "notFoundPathsHint",
      kind: "list",
      placeholder: "/404",
      valid: list(path),
    },
  },
  siteSearch: {
    params: {
      label: "searchParams",
      kind: "list",
      placeholder: "q, query",
      valid: validSearchParams,
    },
    recordQuery: { label: "recordQuery", kind: "switch" },
    instant: { label: "instantSearch", kind: "switch" },
    excludePaths: paths,
  },
} satisfies Partial<Record<TrackerFeature, Record<string, Field>>>;

export type SimplePlugin = keyof typeof PLUGIN_FIELDS;

export const isSimplePlugin = (
  feature: TrackerFeature,
): feature is SimplePlugin => feature in PLUGIN_FIELDS;

type Values = Record<string, boolean | number | string | string[]>;

export function PluginFields({
  feature,
  value,
  valid,
  copy,
  onChange,
}: {
  feature: SimplePlugin;
  value: object;
  valid: boolean;
  copy: PluginFieldsCopy;
  onChange: (value: object) => void;
}) {
  const id = useId();
  const values = value as Values;
  const fields = Object.entries<Field>(PLUGIN_FIELDS[feature]);
  return (
    <div>
      <div className="space-y-4">
        {fields.map(([name, field]) => {
          const current = values[name];
          const set = (next: Values[string]) =>
            onChange({ ...values, [name]: next });
          const fieldId = `${id}-${name}`;
          if (field.kind === "switch")
            return (
              <SwitchField
                key={name}
                label={copy[field.label]}
                checked={current === true}
                onCheckedChange={set}
              />
            );
          if (field.kind === "choices") {
            const chosen = current as string[];
            return (
              <fieldset key={name} className="min-w-0">
                <legend className="mb-2 text-xs">{copy[field.label]}</legend>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {field.options.map((option) => (
                    <Label key={option} htmlFor={`${fieldId}-${option}`}>
                      <Checkbox
                        id={`${fieldId}-${option}`}
                        checked={chosen.includes(option)}
                        onCheckedChange={(checked) =>
                          set(
                            field.options.filter((item) =>
                              item === option
                                ? checked === true
                                : chosen.includes(item),
                            ),
                          )
                        }
                      />
                      {copy.options[option]}
                    </Label>
                  ))}
                </div>
              </fieldset>
            );
          }
          return (
            <EditorField key={name} id={fieldId} label={copy[field.label]}>
              {field.kind === "number" ? (
                <Input
                  id={fieldId}
                  type="number"
                  min={field.min}
                  max={field.max}
                  step={1}
                  aria-invalid={
                    !Number.isInteger(current) ||
                    (current as number) < field.min ||
                    (current as number) > field.max
                  }
                  value={Number.isNaN(current) ? "" : (current as number)}
                  onChange={(event) => set(event.currentTarget.valueAsNumber)}
                />
              ) : field.kind === "text" ? (
                <Input
                  id={fieldId}
                  value={current as string}
                  placeholder={field.placeholder}
                  aria-invalid={!field.valid(current)}
                  onChange={(event) => set(event.currentTarget.value.trim())}
                />
              ) : (
                <DraftInput
                  id={fieldId}
                  value={current as string[]}
                  format={joinList}
                  parse={field.parse ?? splitList}
                  placeholder={field.placeholder}
                  aria-invalid={!field.valid(current)}
                  onChange={set}
                />
              )}
              {field.hint && (
                <p className="text-xs text-muted-foreground">
                  {copy[field.hint]}
                </p>
              )}
            </EditorField>
          );
        })}
      </div>
      <AnimatedMessage error>{!valid && copy.invalid}</AnimatedMessage>
    </div>
  );
}
