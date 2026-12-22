import type { ReactNode } from "react";
import { useId, useState } from "react";
import type {
  AnchorConfig,
  UiConfig,
} from "@insightflare/sdk-config/anchor-ui";
import { validAnchor } from "@insightflare/sdk-config/anchor-ui";
import {
  COMMERCE_ACTIONS,
  type CommerceConfig,
} from "@insightflare/sdk-config/commerce-bridge";
import type { CustomDomConfig } from "@insightflare/sdk-config/custom-dom";
import {
  type DataLayerConfig,
  type MappingField,
  safeMappingField,
} from "@insightflare/sdk-config/data-layer";
import type { ElementMarker } from "@insightflare/sdk-config/element-observations";
import type { UiAction, UiType } from "@insightflare/sdk-core/anchor-ui";
import { isRevenueCurrency } from "@insightflare/sdk-core/currencies";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Checkbox } from "@insightflare/ui/checkbox";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Switch } from "@insightflare/ui/switch";
import { RiAddLine, RiDeleteBinLine } from "@remixicon/react";
import { AnimatePresence, motion } from "motion/react";

import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { cn } from "@/lib/utils";

import { AnimatedMessage } from "./animated-message";

export type RuleFieldsCopy =
  AppMessages["siteSettings"]["plugins"]["ruleFields"];

const DOM_PREFIX = "if:analytics:";
const UI_TYPES = [
  "tab",
  "accordion",
  "dialog",
  "dropdown",
  "drawer",
  "other",
] as const satisfies readonly UiType[];
const UI_ACTIONS = [
  "open",
  "close",
  "expand",
  "collapse",
  "select",
] as const satisfies readonly UiAction[];
const FIELD_KINDS = ["enum", "boolean", "count"] as const;

// Marks the input to fix. The shared validators still decide what can be saved.
export const validName = (value: string, max = 48) =>
  value.length <= max &&
  /^[a-zA-Z][a-zA-Z0-9_-]*$/u.test(value) &&
  !(value in {}) &&
  value !== "prototype";
const validNames = (values: string[], max?: number) =>
  values.length <= 32 &&
  new Set(values).size === values.length &&
  values.every((value) => validName(value, max));
export const validSelector = (selector: string) =>
  validAnchor({
    markers: [{ key: "section", selector }],
    allowApp: false,
    maxPerMinute: 1,
  });
const privateName = (value: string) =>
  validName(value) && !safeMappingField(value);
export const repeated = (values: string[], value: string) =>
  values.filter((item) => item === value).length > 1;
export const splitList = (text: string) =>
  text
    .split(/[,，、\n]/u)
    .map((item) => item.trim())
    .filter(Boolean);
export const joinList = (values: string[]) => values.join(", ");

type FixedValues = Record<string, string | boolean>;
const formatFixed = (values: FixedValues) =>
  Object.entries(values)
    .map(([name, value]) => `${name}=${value}`)
    .join(", ");
const parseFixed = (text: string): FixedValues =>
  Object.fromEntries(
    splitList(text).map((item) => {
      const [name, ...rest] = item.split("=").map((part) => part.trim());
      const value = rest.join("=");
      return [
        name,
        value === "true" || value === "false" ? value === "true" : value,
      ];
    }),
  );

/** Keeps what was typed for as long as it still means the current value. */
export function DraftInput<T>({
  value,
  format,
  parse,
  onChange,
  ...props
}: {
  id: string;
  value: T;
  format: (value: T) => string;
  parse: (text: string) => T;
  onChange: (value: T) => void;
  placeholder?: string;
  "aria-invalid"?: boolean;
}) {
  const [draft, setDraft] = useState<string>();
  const current =
    draft !== undefined &&
    JSON.stringify(parse(draft)) === JSON.stringify(value)
      ? draft
      : format(value);
  return (
    <Input
      {...props}
      value={current}
      onChange={(event) => {
        const text = event.currentTarget.value;
        setDraft(text);
        onChange(parse(text));
      }}
    />
  );
}

export function EditorField({
  id,
  label,
  children,
}: {
  id: string;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0 space-y-2">
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  );
}

export function SwitchField({
  label,
  checked,
  onCheckedChange,
}: {
  label: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex min-h-5 items-center justify-between gap-3">
      <Label htmlFor={id}>{label}</Label>
      <Switch id={id} checked={checked} onCheckedChange={onCheckedChange} />
    </div>
  );
}

function LimitField({
  copy,
  max,
  value,
  onChange,
}: {
  copy: RuleFieldsCopy;
  max: number;
  value: number;
  onChange: (value: number) => void;
}) {
  const id = useId();
  return (
    <EditorField id={id} label={formatI18nTemplate(copy.maxPerMinute, { max })}>
      <NumberInput id={id} max={max} value={value} onChange={onChange} />
    </EditorField>
  );
}

function NumberInput({
  id,
  max,
  value,
  onChange,
}: {
  id: string;
  max: number;
  value: number;
  onChange: (value: number) => void;
}) {
  return (
    <Input
      id={id}
      type="number"
      min={1}
      max={max}
      step={1}
      aria-invalid={!Number.isInteger(value) || value < 1 || value > max}
      value={Number.isFinite(value) ? value : ""}
      onChange={(event) => onChange(event.currentTarget.valueAsNumber)}
    />
  );
}

/** Rows fade in and out; the surrounding card resizer follows the height. */
export function EditorRows<T>({
  items,
  max,
  create,
  addLabel,
  removeLabel,
  onChange,
  children,
}: {
  items: T[];
  max: number;
  create: () => T;
  addLabel: string;
  removeLabel: string;
  onChange: (items: T[]) => void;
  children: (item: T, update: (item: T) => void, rowId: string) => ReactNode;
}) {
  const listId = useId();
  const [ids, setIds] = useState(() => items.map((_, index) => index));
  return (
    <div>
      <AnimatePresence initial={false}>
        {items.map((item, index) => (
          <motion.div
            key={ids[index] ?? `extra-${index}`}
            data-rule-row
            className="mb-3 flex items-start gap-2 border p-3"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, pointerEvents: "none" }}
            transition={{ duration: 0.14 }}
          >
            <div className="min-w-0 flex-1">
              {children(
                item,
                (next) =>
                  onChange(items.map((old, i) => (i === index ? next : old))),
                `${listId}-${ids[index] ?? `extra-${index}`}`,
              )}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={removeLabel}
              title={removeLabel}
              onClick={() => {
                setIds(ids.filter((_, i) => i !== index));
                onChange(items.filter((_, i) => i !== index));
              }}
            >
              <RiDeleteBinLine />
            </Button>
          </motion.div>
        ))}
      </AnimatePresence>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={items.length >= max}
        onClick={() => {
          setIds([...ids, Math.max(-1, ...ids) + 1]);
          onChange([...items, create()]);
        }}
      >
        <RiAddLine data-icon="inline-start" />
        {addLabel}
      </Button>
    </div>
  );
}

export function AnchorEditor({
  value,
  valid,
  copy,
  onChange,
}: {
  value: AnchorConfig;
  valid: boolean;
  copy: RuleFieldsCopy;
  onChange: (value: AnchorConfig) => void;
}) {
  const keys = value.markers.map((marker) => marker.key);
  const selectors = value.markers.flatMap((marker) => marker.selector ?? []);
  const selectorsValid =
    selectors.every(validSelector) &&
    new Set(selectors).size === selectors.length;
  return (
    <div>
      <div className="space-y-4">
        <EditorRows
          items={value.markers}
          max={64}
          create={(): ElementMarker => ({ key: "" })}
          addLabel={copy.addSection}
          removeLabel={copy.remove}
          onChange={(markers) => onChange({ ...value, markers })}
        >
          {(marker, update, id) => (
            <div className="grid gap-3 sm:grid-cols-2">
              <EditorField id={`${id}-key`} label={copy.sectionName}>
                <Input
                  id={`${id}-key`}
                  value={marker.key}
                  placeholder="configuration"
                  aria-invalid={
                    !validName(marker.key, 64) || repeated(keys, marker.key)
                  }
                  onChange={(event) =>
                    update({ ...marker, key: event.currentTarget.value.trim() })
                  }
                />
              </EditorField>
              <EditorField id={`${id}-selector`} label={copy.selector}>
                <Input
                  id={`${id}-selector`}
                  value={marker.selector ?? ""}
                  placeholder=".toc-link"
                  aria-invalid={
                    marker.selector !== undefined &&
                    (!validSelector(marker.selector) ||
                      repeated(selectors, marker.selector))
                  }
                  onChange={(event) => {
                    const selector = event.currentTarget.value.trim();
                    update({
                      key: marker.key,
                      ...(selector ? { selector } : {}),
                    });
                  }}
                />
              </EditorField>
            </div>
          )}
        </EditorRows>
        <SwitchField
          label={copy.allowApp}
          checked={value.allowApp}
          onCheckedChange={(allowApp) => onChange({ ...value, allowApp })}
        />
        <LimitField
          copy={copy}
          max={60}
          value={value.maxPerMinute}
          onChange={(maxPerMinute) => onChange({ ...value, maxPerMinute })}
        />
      </div>
      <AnimatedMessage error>
        {!valid &&
          (!value.markers.length
            ? copy.empty
            : selectorsValid
              ? copy.invalid
              : copy.invalidSelector)}
      </AnimatedMessage>
    </div>
  );
}

export function UiEditor({
  value,
  valid,
  copy,
  onChange,
}: {
  value: UiConfig;
  valid: boolean;
  copy: RuleFieldsCopy;
  onChange: (value: UiConfig) => void;
}) {
  const keys = value.components.map((component) => component.key);
  return (
    <div>
      <EditorRows
        items={value.components}
        max={32}
        create={(): UiConfig["components"][number] => ({
          key: "",
          type: "accordion",
          actions: ["expand", "collapse"],
          options: [],
          maxPerMinute: 20,
        })}
        addLabel={copy.addComponent}
        removeLabel={copy.remove}
        onChange={(components) => onChange({ components })}
      >
        {(component, update, id) => (
          <div className="grid gap-3 sm:grid-cols-2">
            <EditorField id={`${id}-key`} label={copy.componentName}>
              <Input
                id={`${id}-key`}
                value={component.key}
                placeholder="faq"
                aria-invalid={
                  !validName(component.key, 64) || repeated(keys, component.key)
                }
                onChange={(event) =>
                  update({
                    ...component,
                    key: event.currentTarget.value.trim(),
                  })
                }
              />
            </EditorField>
            <EditorField id={`${id}-type`} label={copy.componentType}>
              <Select
                value={component.type}
                onValueChange={(type) =>
                  update({ ...component, type: type as UiType })
                }
              >
                <SelectTrigger id={`${id}-type`} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {UI_TYPES.map((type) => (
                    <SelectItem key={type} value={type}>
                      {copy.componentTypes[type]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </EditorField>
            <fieldset className="min-w-0 sm:col-span-2">
              <legend className="mb-2 text-xs leading-none">
                {copy.actions}
              </legend>
              <div className="flex flex-wrap gap-x-5 gap-y-3">
                {UI_ACTIONS.map((action) => (
                  <Label key={action} htmlFor={`${id}-${action}`}>
                    <Checkbox
                      id={`${id}-${action}`}
                      checked={component.actions.includes(action)}
                      aria-invalid={!component.actions.length}
                      onCheckedChange={(checked) =>
                        update({
                          ...component,
                          actions: UI_ACTIONS.filter((item) =>
                            item === action
                              ? checked === true
                              : component.actions.includes(item),
                          ),
                        })
                      }
                    />
                    {copy.actionNames[action]}
                  </Label>
                ))}
              </div>
            </fieldset>
            <EditorField id={`${id}-options`} label={copy.options}>
              <DraftInput
                id={`${id}-options`}
                value={component.options}
                format={joinList}
                parse={splitList}
                placeholder="monthly, yearly"
                aria-invalid={
                  !validNames(component.options, 64) ||
                  (component.actions.includes("select") &&
                    !component.options.length)
                }
                onChange={(options) => update({ ...component, options })}
              />
            </EditorField>
            <LimitField
              copy={copy}
              max={60}
              value={component.maxPerMinute}
              onChange={(maxPerMinute) =>
                update({ ...component, maxPerMinute })
              }
            />
          </div>
        )}
      </EditorRows>
      <AnimatedMessage error>
        {!valid && (value.components.length ? copy.invalid : copy.empty)}
      </AnimatedMessage>
    </div>
  );
}

function fieldOfKind(field: MappingField, kind: string): MappingField {
  const { from, to } = field;
  return kind === "boolean"
    ? { from, to, type: "boolean" }
    : kind === "count"
      ? { from, to, type: "count", max: 100 }
      : { from, to, type: "enum", values: [] };
}

function MappingFields({
  value,
  copy,
  onChange,
}: {
  value: MappingField[];
  copy: RuleFieldsCopy;
  onChange: (value: MappingField[]) => void;
}) {
  const names = value.map((field) => field.to);
  return (
    <EditorRows
      items={value}
      max={12}
      create={(): MappingField => ({
        from: "",
        to: "",
        type: "enum",
        values: [],
      })}
      addLabel={copy.addProperty}
      removeLabel={copy.remove}
      onChange={onChange}
    >
      {(field, update, id) => (
        <div className="grid gap-3 sm:grid-cols-2">
          <EditorField id={`${id}-from`} label={copy.propertyFrom}>
            <Input
              id={`${id}-from`}
              value={field.from}
              placeholder="method"
              aria-invalid={!safeMappingField(field.from)}
              onChange={(event) => {
                const from = event.currentTarget.value.trim();
                // Most properties keep their name; follow until it is changed.
                update({
                  ...field,
                  from,
                  to: field.to === field.from ? from : field.to,
                });
              }}
            />
          </EditorField>
          <EditorField id={`${id}-to`} label={copy.propertyTo}>
            <Input
              id={`${id}-to`}
              value={field.to}
              placeholder="method"
              aria-invalid={
                !safeMappingField(field.to) || repeated(names, field.to)
              }
              onChange={(event) =>
                update({ ...field, to: event.currentTarget.value.trim() })
              }
            />
          </EditorField>
          <EditorField id={`${id}-kind`} label={copy.propertyKind}>
            <Select
              value={field.type}
              onValueChange={(kind) => update(fieldOfKind(field, kind))}
            >
              <SelectTrigger id={`${id}-kind`} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {FIELD_KINDS.map((kind) => (
                  <SelectItem key={kind} value={kind}>
                    {copy.propertyKinds[kind]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </EditorField>
          <AutoResizer initial={false} duration={0.2}>
            <AutoTransition
              initial={false}
              transitionKey={field.type}
              duration={0.14}
            >
              {field.type === "enum" ? (
                <EditorField id={`${id}-values`} label={copy.propertyValues}>
                  <DraftInput
                    id={`${id}-values`}
                    value={field.values}
                    format={joinList}
                    parse={splitList}
                    placeholder="email, social"
                    aria-invalid={
                      !field.values.length || !validNames(field.values)
                    }
                    onChange={(values) => update({ ...field, values })}
                  />
                </EditorField>
              ) : field.type === "count" ? (
                <EditorField id={`${id}-max`} label={copy.propertyMax}>
                  <NumberInput
                    id={`${id}-max`}
                    max={10000}
                    value={field.max}
                    onChange={(max) => update({ ...field, max })}
                  />
                </EditorField>
              ) : null}
            </AutoTransition>
          </AutoResizer>
        </div>
      )}
    </EditorRows>
  );
}

/** Data layer and custom DOM rules share one shape; DOM rules add constants. */
export function MappingEditor<T extends DataLayerConfig | CustomDomConfig>({
  value,
  valid,
  dom = false,
  copy,
  onChange,
}: {
  value: T;
  valid: boolean;
  dom?: boolean;
  copy: RuleFieldsCopy;
  onChange: (value: T) => void;
}) {
  type Rule = CustomDomConfig["rules"][number];
  const rules: Rule[] = value.rules;
  const prefix = dom ? DOM_PREFIX : "";
  const sources = rules.map((rule) => rule.source);
  const targets = rules.map((rule) => rule.target);
  const hasPrivateName = rules.some((rule) =>
    [
      ...rule.fields.flatMap((field) => [field.from, field.to]),
      ...Object.keys(rule.fixed ?? {}),
    ].some(privateName),
  );
  return (
    <div>
      <div className="space-y-4">
        <EditorRows
          items={rules}
          max={24}
          create={(): Rule => ({ source: prefix, target: "", fields: [] })}
          addLabel={copy.addEvent}
          removeLabel={copy.remove}
          onChange={(next) => onChange({ ...value, rules: next })}
        >
          {(rule, update, id) => {
            const source = rule.source.startsWith(prefix)
              ? rule.source.slice(prefix.length)
              : rule.source;
            return (
              <div className="space-y-3">
                <div className={cn("grid gap-3", !dom && "sm:grid-cols-2")}>
                  <EditorField
                    id={`${id}-source`}
                    label={dom ? copy.domSource : copy.eventSource}
                  >
                    <div className="flex items-center gap-2">
                      {dom && (
                        <span
                          id={`${id}-prefix`}
                          className="text-xs text-muted-foreground"
                        >
                          {DOM_PREFIX}
                        </span>
                      )}
                      <Input
                        id={`${id}-source`}
                        aria-describedby={dom ? `${id}-prefix` : undefined}
                        value={source}
                        placeholder={dom ? "article_bookmark" : "sign_up"}
                        aria-invalid={
                          !validName(source) || repeated(sources, rule.source)
                        }
                        onChange={(event) =>
                          update({
                            ...rule,
                            source: prefix + event.currentTarget.value.trim(),
                          })
                        }
                      />
                    </div>
                  </EditorField>
                  <EditorField id={`${id}-target`} label={copy.eventTarget}>
                    <Input
                      id={`${id}-target`}
                      value={rule.target}
                      placeholder={dom ? "article_bookmark" : "signup_intent"}
                      aria-invalid={
                        !validName(rule.target) ||
                        repeated(targets, rule.target) ||
                        sources.includes(rule.target)
                      }
                      onChange={(event) =>
                        update({
                          ...rule,
                          target: event.currentTarget.value.trim(),
                        })
                      }
                    />
                  </EditorField>
                </div>
                <fieldset className="min-w-0">
                  <legend className="mb-2 text-xs leading-none">
                    {copy.properties}
                  </legend>
                  <MappingFields
                    value={rule.fields}
                    copy={copy}
                    onChange={(fields) => update({ ...rule, fields })}
                  />
                </fieldset>
                {dom && (
                  <EditorField id={`${id}-fixed`} label={copy.fixed}>
                    <DraftInput
                      id={`${id}-fixed`}
                      value={rule.fixed ?? {}}
                      format={formatFixed}
                      parse={parseFixed}
                      placeholder="placement=sidebar"
                      aria-invalid={
                        Object.keys(rule.fixed ?? {}).length > 6 ||
                        Object.entries(rule.fixed ?? {}).some(
                          ([name, item]) =>
                            !safeMappingField(name) ||
                            rule.fields.some((field) => field.to === name) ||
                            (typeof item === "string" && !validName(item)),
                        )
                      }
                      onChange={(fixed) => {
                        const { fixed: _, ...rest } = rule;
                        update(
                          Object.keys(fixed).length ? { ...rest, fixed } : rest,
                        );
                      }}
                    />
                  </EditorField>
                )}
              </div>
            );
          }}
        </EditorRows>
        <LimitField
          copy={copy}
          max={120}
          value={value.maxPerMinute}
          onChange={(maxPerMinute) => onChange({ ...value, maxPerMinute })}
        />
      </div>
      <AnimatedMessage error>
        {!valid &&
          (!rules.length
            ? copy.empty
            : hasPrivateName
              ? copy.privateProperty
              : copy.invalid)}
      </AnimatedMessage>
    </div>
  );
}

export function CommerceEditor({
  value,
  valid,
  copy,
  onChange,
}: {
  value: CommerceConfig;
  valid: boolean;
  copy: RuleFieldsCopy;
  onChange: (value: CommerceConfig) => void;
}) {
  const id = useId();
  const names = Object.values(value.targets);
  const needsItem = (
    ["view_item", "add_to_cart", "remove_from_cart"] as const
  ).some((action) => value.targets[action] !== undefined);
  const missingItem =
    needsItem && !value.itemKeys.length && !value.categories.length;
  return (
    <div>
      <div className="space-y-4">
        <fieldset className="min-w-0">
          <legend className="mb-3 text-xs leading-none">
            {copy.commerceActions}
          </legend>
          <div className="divide-y border">
            {COMMERCE_ACTIONS.map((action) => {
              const target = value.targets[action];
              const rowId = `${id}-${action}`;
              const { [action]: _, ...others } = value.targets;
              return (
                <div key={action} className="p-3">
                  <div className="flex items-center justify-between gap-3">
                    <Label htmlFor={rowId}>
                      {copy.commerceActionNames[action]}
                    </Label>
                    <Switch
                      id={rowId}
                      checked={target !== undefined}
                      onCheckedChange={(checked) =>
                        onChange({
                          ...value,
                          targets: checked
                            ? { ...others, [action]: action }
                            : others,
                        })
                      }
                    />
                  </div>
                  <AutoResizer initial={false} duration={0.2}>
                    <AutoTransition
                      initial={false}
                      transitionKey={target === undefined ? "off" : "on"}
                      duration={0.14}
                    >
                      {target !== undefined && (
                        <div className="p-px pt-3">
                          <Input
                            value={target}
                            aria-label={`${copy.commerceActionNames[action]}: ${copy.eventTarget}`}
                            placeholder={action}
                            aria-invalid={
                              !validName(target) || repeated(names, target)
                            }
                            onChange={(event) =>
                              onChange({
                                ...value,
                                targets: {
                                  ...value.targets,
                                  [action]: event.currentTarget.value.trim(),
                                },
                              })
                            }
                          />
                        </div>
                      )}
                    </AutoTransition>
                  </AutoResizer>
                </div>
              );
            })}
          </div>
        </fieldset>
        <div>
          <div className="grid gap-3 sm:grid-cols-2">
            {(["itemKeys", "categories"] as const).map((field) => (
              <EditorField
                key={field}
                id={`${id}-${field}`}
                label={copy[field]}
              >
                <DraftInput
                  id={`${id}-${field}`}
                  value={value[field]}
                  format={joinList}
                  parse={splitList}
                  placeholder={
                    field === "itemKeys" ? "pro_plan, starter_plan" : "plans"
                  }
                  aria-invalid={!validNames(value[field])}
                  onChange={(next) => onChange({ ...value, [field]: next })}
                />
              </EditorField>
            ))}
          </div>
          <AnimatedMessage>{missingItem && copy.itemHint}</AnimatedMessage>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <EditorField id={`${id}-currency`} label={copy.currency}>
            <Input
              id={`${id}-currency`}
              value={value.quoteCurrency || ""}
              maxLength={3}
              placeholder="USD"
              aria-invalid={
                value.quoteCurrency !== false &&
                !isRevenueCurrency(value.quoteCurrency)
              }
              onChange={(event) =>
                onChange({
                  ...value,
                  quoteCurrency:
                    event.currentTarget.value.trim().toUpperCase() || false,
                })
              }
            />
          </EditorField>
          <LimitField
            copy={copy}
            max={120}
            value={value.maxPerMinute}
            onChange={(maxPerMinute) => onChange({ ...value, maxPerMinute })}
          />
        </div>
      </div>
      <AnimatedMessage error>
        {!valid && (names.length ? copy.invalid : copy.emptyActions)}
      </AnimatedMessage>
    </div>
  );
}
