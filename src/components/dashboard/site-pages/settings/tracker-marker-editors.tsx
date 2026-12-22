import type { ReactNode } from "react";
import { useId } from "react";
import type { ElementMarker } from "@insightflare/sdk-config/element-observations";
import type { FileSelectionConfig } from "@insightflare/sdk-config/file-selection";
import type { FormCopyRule } from "@insightflare/sdk-config/form-copy-settings";
import { validFormCopyConfig } from "@insightflare/sdk-config/form-copy-settings";
import type { SiteSearchConfig } from "@insightflare/sdk-config/site-search";
import { isSiteSearchConfig } from "@insightflare/sdk-config/site-search";
import {
  COPY_TYPES,
  FIELD_TYPES,
  FORM_TYPES,
  safeObservationKey,
} from "@insightflare/sdk-core/form-copy-observations";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Input } from "@insightflare/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";

import { AnimatedMessage } from "./animated-message";
import {
  DraftInput,
  EditorField,
  EditorRows,
  joinList,
  repeated,
  type RuleFieldsCopy,
  splitList,
  SwitchField,
  validName,
  validSelector,
} from "./tracker-rule-editors";

const NONE = "none";
const validClassOrId = (selector: string) =>
  validFormCopyConfig({ rules: [{ key: "item", selector }] }, "clipboard");
const invalidNameIn = (names: string[], name: string) =>
  !safeObservationKey(name) || repeated(names, name);
const collect = <T,>(items: T[], read: (item: T) => string | undefined) =>
  items.flatMap((item) => read(item) ?? []);

/** Says what to fix, or that an empty list does not collect anything yet. */
function RuleMessage({
  copy,
  empty,
  error,
}: {
  copy: RuleFieldsCopy;
  empty: boolean;
  error: string | false;
}) {
  return (
    <AnimatedMessage error={Boolean(error)}>
      {error || (empty && copy.notCollecting)}
    </AnimatedMessage>
  );
}

function TextField({
  id,
  label,
  value,
  placeholder,
  invalid,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  placeholder?: string;
  invalid: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <EditorField id={id} label={label}>
      <Input
        id={id}
        value={value}
        placeholder={placeholder}
        aria-invalid={invalid}
        onChange={(event) => onChange(event.currentTarget.value.trim())}
      />
    </EditorField>
  );
}

function SelectField<T extends string>({
  id,
  label,
  value,
  options,
  invalid = false,
  onChange,
}: {
  id: string;
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  invalid?: boolean;
  onChange: (value: T) => void;
}) {
  return (
    <EditorField id={id} label={label}>
      <Select value={value} onValueChange={(next) => onChange(next as T)}>
        <SelectTrigger id={id} className="w-full" aria-invalid={invalid}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </EditorField>
  );
}

function RowGrid({ children }: { children: ReactNode }) {
  return <div className="grid gap-3 sm:grid-cols-2">{children}</div>;
}

/** Forms and copy areas: a name, an optional type and an optional selector. */
export function BindingEditor({
  kind,
  rules,
  valid,
  copy,
  onChange,
}: {
  kind: "form" | "copy";
  rules: FormCopyRule[];
  valid: boolean;
  copy: RuleFieldsCopy;
  onChange: (rules: FormCopyRule[]) => void;
}) {
  const form = kind === "form";
  const names = rules.map((rule) => rule.key);
  const selectors = collect(rules, (rule) => rule.selector);
  const badSelector = (selector: string) =>
    !validClassOrId(selector) || repeated(selectors, selector);
  const types = [
    { value: NONE, label: copy.unspecified },
    ...(form
      ? FORM_TYPES.map((value) => ({ value, label: copy.formTypes[value] }))
      : COPY_TYPES.map((value) => ({ value, label: copy.copyTypes[value] }))),
  ];
  return (
    <div>
      <EditorRows
        items={rules}
        max={32}
        create={(): FormCopyRule => ({ key: "" })}
        addLabel={form ? copy.addForm : copy.addArea}
        removeLabel={copy.remove}
        onChange={onChange}
      >
        {(rule, update, id) => (
          <RowGrid>
            <TextField
              id={`${id}-key`}
              label={form ? copy.formName : copy.areaName}
              value={rule.key}
              placeholder={form ? "signup" : "snippet"}
              invalid={invalidNameIn(names, rule.key)}
              onChange={(key) => update({ ...rule, key })}
            />
            <SelectField
              id={`${id}-type`}
              label={copy.itemType}
              value={rule.type ?? NONE}
              options={types}
              onChange={(next) => {
                const { type: _, ...rest } = rule;
                update(next === NONE ? rest : { ...rest, type: next });
              }}
            />
            <TextField
              id={`${id}-selector`}
              label={copy.elementSelector}
              value={rule.selector ?? ""}
              placeholder={form ? "#signup" : ".code-snippet"}
              invalid={
                rule.selector !== undefined && badSelector(rule.selector)
              }
              onChange={(next) => {
                const { selector: _, ...rest } = rule;
                update(next ? { ...rest, selector: next } : rest);
              }}
            />
          </RowGrid>
        )}
      </EditorRows>
      <RuleMessage
        copy={copy}
        empty={!rules.length}
        error={
          !valid &&
          (selectors.some(badSelector)
            ? copy.invalidClassOrId
            : copy.invalidLower)
        }
      />
    </div>
  );
}

export function FormFieldEditor({
  rules,
  valid,
  copy,
  onChange,
}: {
  rules: FormCopyRule[];
  valid: boolean;
  copy: RuleFieldsCopy;
  onChange: (rules: FormCopyRule[]) => void;
}) {
  const names = rules.map((rule) => rule.key);
  const types = FIELD_TYPES.map((value) => ({
    value: value as string,
    label: copy.fieldTypes[value],
  }));
  return (
    <div>
      <EditorRows
        items={rules}
        max={20}
        create={(): FormCopyRule => ({
          // Fields are usually added one form at a time.
          formKey: rules.at(-1)?.formKey ?? "",
          key: "",
          type: "text",
        })}
        addLabel={copy.addFormField}
        removeLabel={copy.remove}
        onChange={onChange}
      >
        {(rule, update, id) => (
          <div className="space-y-3">
            <RowGrid>
              <TextField
                id={`${id}-form`}
                label={copy.formName}
                value={rule.formKey ?? ""}
                placeholder="contact"
                invalid={!safeObservationKey(rule.formKey)}
                onChange={(formKey) => update({ ...rule, formKey })}
              />
              <TextField
                id={`${id}-key`}
                label={copy.fieldName}
                value={rule.key}
                placeholder="topic"
                invalid={invalidNameIn(names, rule.key)}
                onChange={(key) => update({ ...rule, key })}
              />
              <SelectField
                id={`${id}-type`}
                label={copy.fieldType}
                value={rule.type ?? "text"}
                options={types}
                onChange={(type) => update({ ...rule, type })}
              />
            </RowGrid>
            <SwitchField
              label={copy.recordValid}
              checked={rule.valid === true}
              onCheckedChange={(checked) => {
                const { valid: _, ...rest } = rule;
                update(checked ? { ...rest, valid: true } : rest);
              }}
            />
          </div>
        )}
      </EditorRows>
      <RuleMessage
        copy={copy}
        empty={!rules.length}
        error={!valid && copy.invalidLower}
      />
    </div>
  );
}

export function FileSelectionEditor({
  rules,
  valid,
  copy,
  onChange,
}: {
  rules: FileSelectionConfig["rules"];
  valid: boolean;
  copy: RuleFieldsCopy;
  onChange: (rules: FileSelectionConfig["rules"]) => void;
}) {
  type Rule = FileSelectionConfig["rules"][number];
  const names = rules.map((rule) => rule.key);
  return (
    <div>
      <EditorRows
        items={rules}
        max={32}
        create={(): Rule => ({ key: "" })}
        addLabel={copy.addUpload}
        removeLabel={copy.remove}
        onChange={onChange}
      >
        {(rule, update, id) => (
          <div className="space-y-3">
            <RowGrid>
              <TextField
                id={`${id}-key`}
                label={copy.uploadName}
                value={rule.key}
                placeholder="attachment"
                invalid={invalidNameIn(names, rule.key)}
                onChange={(key) => update({ ...rule, key })}
              />
              <TextField
                id={`${id}-form`}
                label={copy.linkedForm}
                value={rule.formKey ?? ""}
                placeholder="contact"
                invalid={
                  rule.formKey !== undefined &&
                  !safeObservationKey(rule.formKey)
                }
                onChange={(next) => {
                  const { formKey: _, ...rest } = rule;
                  update(next ? { ...rest, formKey: next } : rest);
                }}
              />
            </RowGrid>
            {(["drop", "sizeBucket"] as const).map((option) => (
              <SwitchField
                key={option}
                label={copy[option]}
                checked={rule[option] === true}
                onCheckedChange={(checked) => {
                  const { [option]: _, ...rest } = rule;
                  update(checked ? { ...rest, [option]: true } : rest);
                }}
              />
            ))}
          </div>
        )}
      </EditorRows>
      <RuleMessage
        copy={copy}
        empty={!rules.length}
        error={!valid && copy.invalidLower}
      />
    </div>
  );
}

export function ElementEditor({
  markers,
  valid,
  copy,
  onChange,
}: {
  markers: ElementMarker[];
  valid: boolean;
  copy: RuleFieldsCopy;
  onChange: (markers: ElementMarker[]) => void;
}) {
  const names = markers.map((marker) => marker.key);
  const selectors = collect(markers, (marker) => marker.selector);
  const badSelector = (selector: string) =>
    !validSelector(selector) || repeated(selectors, selector);
  const set = (
    marker: ElementMarker,
    field: "group" | "selector",
    next: string,
  ) => {
    const { [field]: _, ...rest } = marker;
    return next ? { ...rest, [field]: next } : rest;
  };
  return (
    <div>
      <EditorRows
        items={markers}
        max={64}
        create={(): ElementMarker => ({ key: "" })}
        addLabel={copy.addElement}
        removeLabel={copy.remove}
        onChange={onChange}
      >
        {(marker, update, id) => (
          <RowGrid>
            <TextField
              id={`${id}-key`}
              label={copy.elementName}
              value={marker.key}
              placeholder="pricing_pro_cta"
              invalid={
                !validName(marker.key, 64) || repeated(names, marker.key)
              }
              onChange={(key) => update({ ...marker, key })}
            />
            <TextField
              id={`${id}-group`}
              label={copy.elementGroup}
              value={marker.group ?? ""}
              placeholder="plans"
              invalid={
                marker.group !== undefined && !validName(marker.group, 64)
              }
              onChange={(next) => update(set(marker, "group", next))}
            />
            <TextField
              id={`${id}-selector`}
              label={copy.elementSelector}
              value={marker.selector ?? ""}
              placeholder=".pro-cta"
              invalid={
                marker.selector !== undefined && badSelector(marker.selector)
              }
              onChange={(next) => update(set(marker, "selector", next))}
            />
          </RowGrid>
        )}
      </EditorRows>
      <RuleMessage
        copy={copy}
        empty={!markers.length}
        error={
          !valid &&
          (selectors.some(badSelector) ? copy.invalidSelector : copy.invalid)
        }
      />
    </div>
  );
}

const NO_SEARCH: SiteSearchConfig = { searchKeys: [], routes: [], terms: [] };
const validSearch = (part: Partial<SiteSearchConfig>) =>
  isSiteSearchConfig({ ...NO_SEARCH, ...part });
const validPath = (path: string) =>
  validSearch({ routes: [{ path, mode: "app", queryKeys: [] }] });
const trimmed = (text: string) => text.trim();
const asTyped = (text: string) => text;

export function SiteSearchEditor({
  value,
  valid,
  labels,
  copy,
  onChange,
}: {
  value: SiteSearchConfig;
  valid: boolean;
  labels: Record<"searchKeys" | "routes" | "terms" | "termsHint", string>;
  copy: RuleFieldsCopy;
  onChange: (value: SiteSearchConfig) => void;
}) {
  type Route = SiteSearchConfig["routes"][number];
  type Term = SiteSearchConfig["terms"][number];
  const id = useId();
  const paths = value.routes.map((route) => route.path);
  const terms = value.terms.map((entry) => entry.term);
  const modes = (["url", "app"] as const).map((mode) => ({
    value: mode,
    label: copy.searchModes[mode],
  }));
  const setSearchKeys = (searchKeys: string[]) =>
    onChange({
      ...value,
      searchKeys,
      // Pages follow a search box while its name is being edited.
      routes:
        searchKeys.length === value.searchKeys.length
          ? value.routes.map((route) => {
              const index = value.searchKeys.indexOf(route.searchKey ?? "");
              return index < 0
                ? route
                : { ...route, searchKey: searchKeys[index] };
            })
          : value.routes,
    });
  return (
    <div>
      <div className="space-y-4">
        <EditorField id={`${id}-boxes`} label={labels.searchKeys}>
          <DraftInput
            id={`${id}-boxes`}
            value={value.searchKeys}
            format={joinList}
            parse={splitList}
            placeholder="docs, products"
            aria-invalid={!validSearch({ searchKeys: value.searchKeys })}
            onChange={setSearchKeys}
          />
        </EditorField>
        <fieldset className="min-w-0">
          <legend className="mb-2 text-xs leading-none">{labels.routes}</legend>
          <EditorRows
            items={value.routes}
            max={12}
            create={(): Route => ({ path: "", queryKeys: [], mode: "url" })}
            addLabel={copy.addPage}
            removeLabel={copy.remove}
            onChange={(routes) => onChange({ ...value, routes })}
          >
            {(route, update, rowId) => {
              const box = route.searchKey;
              const boxes = [
                ...new Set([...value.searchKeys, ...(box ? [box] : [])]),
              ];
              return (
                <div>
                  <RowGrid>
                    <TextField
                      id={`${rowId}-path`}
                      label={copy.pagePath}
                      value={route.path}
                      placeholder="/search"
                      invalid={
                        !validPath(route.path) || repeated(paths, route.path)
                      }
                      onChange={(path) => update({ ...route, path })}
                    />
                    <SelectField
                      id={`${rowId}-mode`}
                      label={copy.searchMode}
                      value={route.mode}
                      options={modes}
                      onChange={(mode) =>
                        update({
                          ...route,
                          mode,
                          queryKeys: mode === "app" ? [] : route.queryKeys,
                        })
                      }
                    />
                    <SelectField
                      id={`${rowId}-box`}
                      label={copy.searchBox}
                      value={box ? `box:${box}` : NONE}
                      options={[
                        { value: NONE, label: copy.unspecified },
                        ...boxes.map((name) => ({
                          value: `box:${name}`,
                          label: name,
                        })),
                      ]}
                      invalid={
                        box !== undefined && !value.searchKeys.includes(box)
                      }
                      onChange={(next) => {
                        const { searchKey: _, ...rest } = route;
                        update(
                          next === NONE
                            ? rest
                            : { ...rest, searchKey: next.slice(4) },
                        );
                      }}
                    />
                  </RowGrid>
                  <AutoResizer initial={false} duration={0.2}>
                    <AutoTransition
                      initial={false}
                      transitionKey={route.mode}
                      duration={0.14}
                    >
                      {route.mode !== "app" && (
                        <div className="p-px pt-3">
                          <EditorField
                            id={`${rowId}-query`}
                            label={copy.queryKeys}
                          >
                            <DraftInput
                              id={`${rowId}-query`}
                              value={route.queryKeys}
                              format={joinList}
                              parse={splitList}
                              placeholder="q"
                              aria-invalid={
                                !validSearch({
                                  routes: [
                                    {
                                      path: "/",
                                      mode: "url",
                                      queryKeys: route.queryKeys,
                                    },
                                  ],
                                })
                              }
                              onChange={(queryKeys) =>
                                update({ ...route, queryKeys })
                              }
                            />
                          </EditorField>
                        </div>
                      )}
                    </AutoTransition>
                  </AutoResizer>
                </div>
              );
            }}
          </EditorRows>
        </fieldset>
        <fieldset className="min-w-0">
          <legend className="mb-2 text-xs leading-none">{labels.terms}</legend>
          <p className="mb-3 text-xs text-muted-foreground">
            {labels.termsHint}
          </p>
          <EditorRows
            items={value.terms}
            max={24}
            create={(): Term => ({ term: "", alias: "" })}
            addLabel={copy.addTerm}
            removeLabel={copy.remove}
            onChange={(next) => onChange({ ...value, terms: next })}
          >
            {(entry, update, rowId) => (
              <RowGrid>
                <EditorField id={`${rowId}-term`} label={copy.searchTerm}>
                  <DraftInput
                    id={`${rowId}-term`}
                    value={entry.term}
                    format={asTyped}
                    parse={trimmed}
                    placeholder="dark mode"
                    aria-invalid={
                      !validSearch({
                        terms: [{ term: entry.term, alias: "name" }],
                      }) || repeated(terms, entry.term)
                    }
                    onChange={(term) => update({ ...entry, term })}
                  />
                </EditorField>
                <TextField
                  id={`${rowId}-alias`}
                  label={copy.eventTarget}
                  value={entry.alias}
                  placeholder="dark_mode"
                  invalid={
                    !validSearch({
                      terms: [{ term: "name", alias: entry.alias }],
                    })
                  }
                  onChange={(alias) => update({ ...entry, alias })}
                />
              </RowGrid>
            )}
          </EditorRows>
        </fieldset>
      </div>
      <RuleMessage
        copy={copy}
        empty={!value.routes.length && !value.searchKeys.length}
        error={!valid && copy.invalidSearch}
      />
    </div>
  );
}
