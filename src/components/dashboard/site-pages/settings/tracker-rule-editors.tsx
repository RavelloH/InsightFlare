import type { ReactNode } from "react";
import { useId, useState } from "react";
import {
  type CustomDomConfig,
  type DataLayerConfig,
  DOM_EVENT_PREFIX,
  enumValue,
  eventName,
  layerName,
  type MappingField,
  type MappingRule,
  MAX_FIELDS,
  MAX_RULES,
  propertyName,
  propertyPath,
} from "@insightflare/sdk-config/layer-plugins";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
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
import { cn } from "@/lib/utils";

import { AnimatedMessage } from "./animated-message";

export type RuleFieldsCopy =
  AppMessages["siteSettings"]["plugins"]["ruleFields"];

const FIELD_KINDS = ["string", "number", "boolean", "enum"] as const;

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
      max={MAX_FIELDS}
      create={(): MappingField => ({ from: "", to: "", type: "string" })}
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
              placeholder="product.category"
              aria-invalid={!propertyPath(field.from)}
              onChange={(event) => {
                const from = event.currentTarget.value.trim();
                const last = (path: string) => path.split(".").pop() ?? "";
                // Most properties keep their name; follow until it is changed.
                update({
                  ...field,
                  from,
                  to: field.to === last(field.from) ? last(from) : field.to,
                });
              }}
            />
          </EditorField>
          <EditorField id={`${id}-to`} label={copy.propertyTo}>
            <Input
              id={`${id}-to`}
              value={field.to}
              placeholder="category"
              aria-invalid={
                !propertyName(field.to) || repeated(names, field.to)
              }
              onChange={(event) =>
                update({ ...field, to: event.currentTarget.value.trim() })
              }
            />
          </EditorField>
          <EditorField id={`${id}-kind`} label={copy.propertyKind}>
            <Select
              value={field.type}
              onValueChange={(type) => {
                const { from, to } = field;
                update(
                  type === "enum"
                    ? { from, to, type, values: [] }
                    : { from, to, type: type as "string" },
                );
              }}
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
              transitionKey={field.type === "enum" ? "values" : "none"}
              duration={0.14}
            >
              {field.type === "enum" && (
                <EditorField id={`${id}-values`} label={copy.propertyValues}>
                  <DraftInput
                    id={`${id}-values`}
                    value={field.values}
                    format={joinList}
                    parse={splitList}
                    placeholder="free, pro"
                    aria-invalid={
                      !field.values.length ||
                      field.values.length > 32 ||
                      new Set(field.values).size !== field.values.length ||
                      !field.values.every(enumValue)
                    }
                    onChange={(values) => update({ ...field, values })}
                  />
                </EditorField>
              )}
            </AutoTransition>
          </AutoResizer>
        </div>
      )}
    </EditorRows>
  );
}

type Rule = MappingRule & CustomDomConfig["rules"][number];

/** Data layer and custom DOM rules share one shape; DOM rules add constants. */
function RuleRows({
  rules,
  dom = false,
  copy,
  onChange,
}: {
  rules: Rule[];
  dom?: boolean;
  copy: RuleFieldsCopy;
  onChange: (rules: Rule[]) => void;
}) {
  const prefix = dom ? DOM_EVENT_PREFIX : "";
  const sources = rules.map((rule) => rule.source);
  const targets = rules.map((rule) => rule.target);
  return (
    <EditorRows
      items={rules}
      max={MAX_RULES}
      create={(): Rule => ({ source: prefix, target: "", fields: [] })}
      addLabel={copy.addEvent}
      removeLabel={copy.remove}
      onChange={onChange}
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
                      {prefix}
                    </span>
                  )}
                  <Input
                    id={`${id}-source`}
                    aria-describedby={dom ? `${id}-prefix` : undefined}
                    value={source}
                    placeholder={dom ? "article_bookmark" : "sign_up"}
                    aria-invalid={
                      !(dom
                        ? /^[\w.:-]{1,64}$/.test(source)
                        : eventName(source)) || repeated(sources, rule.source)
                    }
                    onChange={(event) => {
                      const typed = event.currentTarget.value;
                      update({
                        ...rule,
                        source: prefix + (dom ? typed.trim() : typed),
                      });
                    }}
                  />
                </div>
              </EditorField>
              <EditorField id={`${id}-target`} label={copy.eventTarget}>
                <Input
                  id={`${id}-target`}
                  value={rule.target}
                  placeholder={dom ? "article_bookmark" : "signup"}
                  aria-invalid={
                    !eventName(rule.target) || repeated(targets, rule.target)
                  }
                  onChange={(event) =>
                    update({ ...rule, target: event.currentTarget.value })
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
                        !propertyName(name) ||
                        rule.fields.some((field) => field.to === name) ||
                        (typeof item === "string" && !enumValue(item)),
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
  );
}

const ruleError = (copy: RuleFieldsCopy, valid: boolean, rules: Rule[]) =>
  !valid && (rules.length ? copy.invalid : copy.empty);

export function CustomDomEditor({
  value,
  valid,
  copy,
  onChange,
}: {
  value: CustomDomConfig;
  valid: boolean;
  copy: RuleFieldsCopy;
  onChange: (value: CustomDomConfig) => void;
}) {
  return (
    <div>
      <RuleRows
        dom
        rules={value.rules}
        copy={copy}
        onChange={(rules) => onChange({ rules })}
      />
      <AnimatedMessage error>
        {ruleError(copy, valid, value.rules)}
      </AnimatedMessage>
    </div>
  );
}

const MODES = ["auto", "mapped"] as const;

export function DataLayerEditor({
  value,
  valid,
  copy,
  onChange,
}: {
  value: DataLayerConfig;
  valid: boolean;
  copy: RuleFieldsCopy;
  onChange: (value: DataLayerConfig) => void;
}) {
  const id = useId();
  const { mode } = value;
  return (
    <div>
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <EditorField id={`${id}-mode`} label={copy.mode}>
            <Select
              value={mode}
              onValueChange={(next) =>
                onChange({ ...value, mode: next as DataLayerConfig["mode"] })
              }
            >
              <SelectTrigger id={`${id}-mode`} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {MODES.map((item) => (
                  <SelectItem key={item} value={item}>
                    {copy.modes[item]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </EditorField>
          <EditorField id={`${id}-layer`} label={copy.layerName}>
            <Input
              id={`${id}-layer`}
              value={value.layerName}
              placeholder="dataLayer"
              aria-invalid={!layerName(value.layerName)}
              onChange={(event) =>
                onChange({
                  ...value,
                  layerName: event.currentTarget.value.trim(),
                })
              }
            />
          </EditorField>
        </div>
        <AutoResizer initial={false} duration={0.2}>
          <AutoTransition initial={false} transitionKey={mode} duration={0.14}>
            {mode === "auto" ? (
              <div className="p-px">
                <EditorField id={`${id}-exclude`} label={copy.excludeEvents}>
                  <DraftInput
                    id={`${id}-exclude`}
                    value={value.excludeEvents}
                    format={joinList}
                    parse={splitList}
                    placeholder="heartbeat, scroll"
                    aria-invalid={
                      value.excludeEvents.length > 32 ||
                      new Set(value.excludeEvents).size !==
                        value.excludeEvents.length ||
                      !value.excludeEvents.every(eventName)
                    }
                    onChange={(excludeEvents) =>
                      onChange({ ...value, excludeEvents })
                    }
                  />
                  <p className="text-xs text-muted-foreground">
                    {copy.autoHint}
                  </p>
                </EditorField>
              </div>
            ) : (
              <RuleRows
                rules={value.rules}
                copy={copy}
                onChange={(rules) => onChange({ ...value, rules })}
              />
            )}
          </AutoTransition>
        </AutoResizer>
      </div>
      <AnimatedMessage error>
        {mode === "mapped"
          ? ruleError(copy, valid, value.rules)
          : !valid && copy.invalid}
      </AnimatedMessage>
    </div>
  );
}
