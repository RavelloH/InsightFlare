/** One figure, written out part by part, and the card that comes of it. */
import { type ReactNode, useId, useState } from "react";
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
import { RiAddLine, RiCloseLine, RiEditLine } from "@remixicon/react";

import { SearchablePicker } from "@/components/dashboard/common/searchable-picker";
import {
  choicesOf,
  type GuidedContext,
  type GuidedField,
  privateField,
  SCALES,
} from "@/lib/custom-dashboards/presets/guided";
import {
  eventName,
  fieldName,
} from "@/lib/custom-dashboards/presets/metric-text";
import {
  CONDITION_OPERATORS,
  type ConditionOperator,
  countsEach,
  EACH_KEEPS,
  fieldProblem,
  keepsText,
  type Metric,
  METRIC_OPERATIONS,
  type MetricCondition,
  type MetricEach,
  type MetricGroup,
  type MetricOperation,
  type MetricPart,
  type MetricUnit,
  needsField,
  needsNumber,
  reachesOf,
  readsLevel,
  splitsAlike,
  suggestedUnit,
  takesEach,
  typedPath,
  unitsConverted,
} from "@/lib/custom-dashboards/presets/metrics";
import {
  eventKey as keyOf,
  parseEventKey,
} from "@/lib/edge/analytics/contract/event-identity";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

import { EventPicker } from "./canvas-event-pickers";

export const EMPTY_METRIC: Metric = {
  operation: "count",
  conditions: [],
  groups: [],
  unit: { kind: "none" },
};

export interface MetricFormProps {
  readonly siteId: string;
  readonly locale: Locale;
  readonly eventKey: string;
  readonly fields: readonly GuidedField[];
  /** The fields of every other event that has been read, by event. */
  readonly others: Readonly<Record<string, readonly GuidedField[]>>;
  readonly context: GuidedContext;
  readonly metric: Metric;
  readonly onChange: (metric: Metric) => void;
  /** Takes in a field that was typed, not picked. */
  readonly onField: (field: GuidedField, event?: string) => void;
  readonly messages: AppMessages;
}

type Shared = Pick<
  MetricFormProps,
  "eventKey" | "fields" | "onField" | "messages"
>;

const WIDTH = "w-full sm:w-56";

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <fieldset className="grid gap-2 sm:grid-cols-[9rem_minmax(0,1fr)] sm:items-start">
      <legend className="contents">
        <span className="text-xs text-muted-foreground sm:pt-2">{label}</span>
      </legend>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {children}
      </div>
    </fieldset>
  );
}

function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T | "";
  options: readonly (readonly [T, string])[];
  onChange: (value: T) => void;
}) {
  return (
    <Select value={value} onValueChange={(next) => onChange(next as T)}>
      <SelectTrigger className={WIDTH} aria-label={label}>
        <SelectValue placeholder={label} />
      </SelectTrigger>
      <SelectContent>
        {options.map(([id, text]) => (
          <SelectItem key={id} value={id}>
            {text}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const TYPES = ["string", "number", "boolean"] as const;

/** Picks a field, or takes the path of one that is not listed. */
function FieldChoice({
  label,
  value,
  use,
  only,
  types = TYPES,
  first = [],
  taken = () => false,
  onChange,
  fields,
  onField,
  messages,
}: Shared & {
  label: string;
  value: string;
  use: Parameters<typeof fieldProblem>[2];
  only?: GuidedField["valueType"];
  /** What the field can hold. */
  types?: readonly GuidedField["valueType"][];
  /** Choices that stand before the fields. */
  first?: readonly { value: string; label: string }[];
  /** Whether something is chosen elsewhere already. */
  taken?: (value: string) => boolean;
  onChange: (value: string) => void;
}) {
  const copy = messages.customAnalyses.metric;
  const id = useId();
  const [typing, setTyping] = useState<{
    text: string;
    type: (typeof TYPES)[number];
  } | null>(null);
  const typed = typing && typedPath(typing.text);
  const listed = fields
    .filter(
      ({ path, valueType }) => (!only || valueType === only) && !taken(path),
    )
    .map(({ path, valueType }) => ({
      value: path,
      label: fieldName(path),
      disabled:
        fieldProblem(fields, path, use) !== null ||
        (types !== TYPES && !types.includes(valueType)),
    }));
  if (typing)
    return (
      <div className="flex w-full flex-wrap items-center gap-2">
        <Input
          id={id}
          autoFocus
          className={WIDTH}
          aria-label={copy.path}
          placeholder={copy.pathHint}
          value={typing.text}
          onChange={(event) => {
            const text = event.target.value;
            const path = typedPath(text);
            const known = fields.find((field) => field.path === path);
            setTyping({
              text,
              // One that was typed before keeps its type until it is changed.
              type:
                TYPES.find((type) => type === known?.valueType) ?? typing.type,
            });
          }}
        />
        {use !== "number" && !only && (
          <Choice
            label={copy.type}
            value={typing.type}
            options={TYPES.filter((type) => types.includes(type)).map(
              (type) => [type, copy.types[type]] as const,
            )}
            onChange={(type) => setTyping({ ...typing, type })}
          />
        )}
        <Button
          type="button"
          variant="outline"
          disabled={!typed}
          onClick={() => {
            if (!typed) return;
            onField({
              path: typed,
              valueType: only ?? (use === "number" ? "number" : typing.type),
              events: 0,
              values: [],
              moreValues: true,
            });
            onChange(typed);
            setTyping(null);
          }}
        >
          {copy.usePath}
        </Button>
        <Button type="button" variant="ghost" onClick={() => setTyping(null)}>
          {messages.customDashboards.actions.cancel}
        </Button>
      </div>
    );
  return (
    <SearchablePicker
      label={label}
      value={value}
      display={
        first.find((item) => item.value === value)?.label ??
        (value ? fieldName(value) : copy.chooseField)
      }
      align="start"
      className={WIDTH}
      searchPlaceholder={copy.searchFields}
      emptyLabel={copy.noFields}
      action={{
        label: copy.manual,
        icon: <RiEditLine className="size-4" aria-hidden />,
        active: false,
        onSelect: () =>
          setTyping({ text: "", type: use === "number" ? "number" : "string" }),
      }}
      groups={[
        { key: "first", items: first.filter(({ value }) => !taken(value)) },
        {
          key: "usable",
          label: copy.usable,
          items: listed.filter(({ disabled }) => !disabled),
        },
        {
          key: "unusable",
          label: copy.unusable,
          items: listed.filter(({ disabled }) => disabled),
        },
      ].filter(({ items }) => items.length)}
      onChange={onChange}
    />
  );
}

/** The values of a condition: ticked where they are listed, or typed. What is
 * typed may be a listed one on the way to a longer one, so it stays apart. */
function Values({
  field,
  choices,
  values,
  onChange,
  messages,
}: {
  field: GuidedField;
  choices: readonly string[];
  values: readonly string[];
  onChange: (values: string[]) => void;
  messages: AppMessages;
}) {
  const copy = messages.customAnalyses.metric;
  const [ticked, setTicked] = useState(() =>
    values.filter((value) => choices.includes(value)),
  );
  const [typed, setTyped] = useState(
    () => values.find((value) => !choices.includes(value)) ?? "",
  );
  const label = choices.length ? copy.otherValue : copy.value;
  const say = (ticked: readonly string[], typed: string) =>
    onChange([...new Set([...ticked, ...(typed ? [typed] : [])])]);
  return (
    <div className="flex w-full flex-wrap items-center gap-x-4 gap-y-2">
      {choices.map((value) => (
        <Label key={value} className="flex min-w-0 gap-2 font-mono">
          <Checkbox
            checked={ticked.includes(value)}
            onCheckedChange={(checked) => {
              const next = checked
                ? [...ticked, value]
                : ticked.filter((item) => item !== value);
              setTicked(next);
              say(next, typed);
            }}
          />
          <span className="truncate">{value}</span>
        </Label>
      ))}
      {(!choices.length || field.moreValues) && (
        <Input
          className={WIDTH}
          aria-label={label}
          placeholder={label}
          inputMode={
            field.valueType === "number" || field.numbers
              ? "decimal"
              : undefined
          }
          value={typed}
          onChange={(event) => {
            setTyped(event.target.value);
            say(ticked, event.target.value);
          }}
        />
      )}
    </div>
  );
}

/** Conditions that all hold at once. */
function Conditions({
  list,
  onChange,
  ...shared
}: Shared & {
  list: readonly MetricCondition[];
  onChange: (list: MetricCondition[]) => void;
}) {
  const copy = shared.messages.customAnalyses.metric;
  // Those after a removed one move up, and are drawn anew.
  const [removed, setRemoved] = useState(0);
  const set = (index: number, next: Partial<MetricCondition>) =>
    onChange(
      list.map((condition, at) =>
        at === index ? { ...condition, ...next } : condition,
      ),
    );
  return (
    <div className="flex w-full flex-col items-start gap-2">
      {list.map((condition, index) => {
        const field = shared.fields.find(({ path }) => path === condition.path);
        const numeric = field?.valueType === "number" || field?.numbers;
        const compares = ["gt", "gte", "lt", "lte"].includes(
          condition.operator,
        );
        const valued = !["present", "absent"].includes(condition.operator);
        const choices =
          field && !compares && !privateField(shared.eventKey, field)
            ? choicesOf(field)
            : [];
        return (
          <fieldset
            key={`${removed} ${index}`}
            className="flex w-full min-w-0 flex-wrap items-center gap-2 border p-2"
          >
            <legend className="sr-only">
              {copy.condition} {index + 1}
            </legend>
            <FieldChoice
              {...shared}
              label={copy.field}
              value={condition.path}
              use={compares ? "number" : "any"}
              onChange={(path) => {
                if (path === condition.path) return;
                const mixed = shared.fields.find(
                  (item) => item.path === path,
                )?.mixed;
                set(index, {
                  path,
                  values: [],
                  // The numbers of a mixed field can only be compared.
                  ...(mixed && !compares ? { operator: "gte" } : {}),
                });
              }}
            />
            <Choice
              label={copy.condition}
              value={condition.operator}
              options={CONDITION_OPERATORS.filter((operator) =>
                ["gt", "gte", "lt", "lte"].includes(operator)
                  ? numeric
                  : !field?.mixed,
              ).map(
                (operator) => [operator, copy.operators[operator]] as const,
              )}
              onChange={(operator: ConditionOperator) =>
                set(index, { operator, values: [] })
              }
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="ml-auto"
              aria-label={copy.removeCondition}
              onClick={() => {
                setRemoved(removed + 1);
                onChange(list.filter((_, at) => at !== index));
              }}
            >
              <RiCloseLine />
            </Button>
            {field && valued && (
              <Values
                key={condition.path + condition.operator + field.valueType}
                field={field}
                choices={choices}
                values={condition.values}
                messages={shared.messages}
                onChange={(values) => set(index, { values })}
              />
            )}
          </fieldset>
        );
      })}
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() =>
          onChange([...list, { path: "", operator: "is", values: [] }])
        }
      >
        <RiAddLine data-icon="inline-start" />
        {copy.addCondition}
      </Button>
    </div>
  );
}

/** The event that a figure of two is read from. */
function PartEvent({
  siteId,
  locale,
  eventKey,
  event,
  onChange,
  messages,
}: Pick<MetricFormProps, "siteId" | "locale" | "eventKey" | "messages"> & {
  event: string | undefined;
  onChange: (event: string | undefined) => void;
}) {
  const copy = messages.customAnalyses.metric;
  return (
    <div className="flex w-full min-w-0 flex-wrap items-center gap-2 text-sm">
      <span className="min-w-0 truncate">
        {formatI18nTemplate(copy.fromEvent, {
          event: eventName(event ?? eventKey),
        })}
      </span>
      <EventPicker
        siteId={siteId}
        locale={locale}
        chosen={[event ?? eventKey]}
        onPick={(target) => {
          const key = parseEventKey(target) ? target : keyOf(target, false);
          onChange(key === eventKey ? undefined : key);
        }}
      />
    </div>
  );
}

const readsNumber = ({ operation }: MetricPart) =>
  operation === "sum" || operation === "latest";
const PART_OPERATIONS = ["count", "distinct", "sum", "latest"] as const;

function Part({
  part,
  onChange,
  ...shared
}: Shared & { part: MetricPart; onChange: (part: MetricPart) => void }) {
  const copy = shared.messages.customAnalyses.metric;
  return (
    <>
      <Choice
        label={copy.operation}
        value={part.operation}
        options={PART_OPERATIONS.map(
          (operation) => [operation, copy.operations[operation]] as const,
        )}
        onChange={(operation) => onChange({ ...part, operation })}
      />
      {part.operation !== "count" && (
        <FieldChoice
          {...shared}
          label={copy.field}
          value={part.path ?? ""}
          use={part.operation === "distinct" ? "value" : "number"}
          onChange={(path) => onChange({ ...part, path })}
        />
      )}
      <Conditions
        {...shared}
        list={part.conditions ?? []}
        onChange={(conditions) => onChange({ ...part, conditions })}
      />
    </>
  );
}

/** One value of each object in place of every record, or how many reach one. */
function Each({
  metric,
  context,
  onChange,
  ...shared
}: Shared & {
  metric: Metric;
  context: GuidedContext;
  onChange: (each: MetricEach | undefined) => void;
}) {
  const copy = shared.messages.customAnalyses.metric;
  const { each, operation } = metric;
  const counts = operation === "count";
  const reach = each?.reach;
  const { fields } = shared;
  const fieldOf = (path: string) => fields.find((item) => item.path === path);
  /** Changes a part, and starts the comparison over where it no longer fits. */
  const set = (next: MetricEach) => {
    const now = next.reach;
    const allowed = now && reachesOf(next.keep, fieldOf(now.path));
    onChange(
      now && !allowed!.includes(now.operator)
        ? { ...next, reach: { ...now, operator: "is", value: "" } }
        : next,
    );
  };
  const setReach = (next: Partial<NonNullable<MetricEach["reach"]>>) =>
    set({ ...each!, reach: { ...reach!, ...next } });
  const reached = reach && fieldOf(reach.path);
  const operators = reach && each ? reachesOf(each.keep, reached) : [];
  // The values of a text, or yes and no.
  const choices =
    reached &&
    each!.keep !== "count" &&
    !operators.includes("gt") &&
    !reached.moreValues &&
    !privateField(shared.eventKey, reached)
      ? choicesOf(reached)
      : [];
  return (
    <>
      <FieldChoice
        {...shared}
        label={copy.each}
        value={each?.by ?? "every"}
        use="value"
        // A yes or no names nothing.
        types={["string", "number"]}
        first={[
          { value: "every", label: copy.every },
          ...(["visitor", "session"] as const)
            .filter((id) => context[`${id}s`] !== "none")
            .map((id) => ({ value: id, label: copy.objects[id] })),
        ]}
        onChange={(by) =>
          onChange(
            by === "every"
              ? undefined
              : {
                  keep: "latest",
                  ...(counts
                    ? { reach: { path: "", operator: "gte", value: "" } }
                    : {}),
                  ...each,
                  // Only records that name an object are counted by it.
                  ...(each?.keep === "count" && !by.startsWith("/")
                    ? { keep: "latest" }
                    : {}),
                  by,
                },
          )
        }
      />
      {each && (
        <Choice
          label={copy.keep}
          value={each.keep}
          // Records are counted by the field that names the object.
          options={EACH_KEEPS.filter(
            (keep) => keep !== "count" || each.by.startsWith("/"),
          ).map((keep) => [keep, copy.keepsLong[keep]] as const)}
          onChange={(keep) => set({ ...each, keep })}
        />
      )}
      {each && counts && reach && (
        <div className="flex w-full flex-wrap items-center gap-2">
          <span className="text-sm">{copy.reach}</span>
          {each.keep !== "count" && (
            <FieldChoice
              {...shared}
              label={copy.field}
              value={reach.path}
              use={
                each.keep === "latest" || each.keep === "first"
                  ? "any"
                  : "number"
              }
              onChange={(path) => setReach({ path, value: "" })}
            />
          )}
          <Choice
            label={copy.condition}
            value={reach.operator}
            options={operators.map((id) => [id, copy.operators[id]] as const)}
            onChange={(operator) => setReach({ operator })}
          />
          {reach.operator === "present" ? null : choices.length ? (
            <Choice
              label={copy.value}
              value={reach.value}
              options={choices.map((value) => [value, value] as const)}
              onChange={(value) => setReach({ value })}
            />
          ) : (
            <Input
              className="w-32"
              aria-label={copy.value}
              placeholder={copy.value}
              inputMode={operators.includes("gt") ? "decimal" : undefined}
              value={reach.value}
              onChange={(event) =>
                setReach({ value: event.target.value.trim() })
              }
            />
          )}
        </div>
      )}
      <p role="note" className="w-full text-xs text-muted-foreground">
        {copy.eachHint}
      </p>
    </>
  );
}

const TIMES = ["day", "week", "month"] as const;
const groupValue = (group: MetricGroup | undefined) =>
  !group
    ? ""
    : group.kind === "field"
      ? group.path
      : group.kind === "time"
        ? group.interval
        : group.kind;
/** None at all where nothing is split by. */
const groupOf = (value: string): MetricGroup[] =>
  value === "none"
    ? []
    : value.startsWith("/")
      ? [{ kind: "field", path: value }]
      : value === "page" || value === "source"
        ? [{ kind: value }]
        : [{ kind: "time", interval: value as (typeof TIMES)[number] }];

function Unit({
  unit,
  conditions,
  kinds,
  onChange,
  ...shared
}: Shared & {
  unit: MetricUnit;
  /** Those of the whole figure, which may keep only some units. */
  conditions: readonly MetricCondition[];
  kinds: readonly MetricUnit["kind"][];
  onChange: (unit: MetricUnit) => void;
}) {
  const { messages, fields } = shared;
  const copy = messages.customAnalyses.metric;
  const { scales } = messages.customAnalyses.metric;
  const start: Record<MetricUnit["kind"], MetricUnit> = {
    none: { kind: "none" },
    percent: { kind: "percent", recorded: "percent" },
    duration: { kind: "duration", recorded: "ms" },
    bytes: { kind: "bytes", shown: "MiB" },
    currency: { kind: "currency", code: "" },
    custom: { kind: "custom", name: "", divideBy: 1 },
    convert: { kind: "convert", name: "", path: "", factors: {} },
  };
  const from =
    unit.kind === "convert"
      ? fields.find(({ path }) => path === unit.path)
      : undefined;
  return (
    <>
      <Choice
        label={copy.unit}
        value={unit.kind}
        options={kinds.map((kind) => [kind, copy.units[kind]] as const)}
        onChange={(kind) => onChange(start[kind])}
      />
      {unit.kind === "percent" && (
        <Choice
          label={copy.recorded}
          value={unit.recorded}
          options={(["percent", "ratio"] as const).map(
            (id) => [id, copy.recordedAs[id]] as const,
          )}
          onChange={(recorded) => onChange({ ...unit, recorded })}
        />
      )}
      {unit.kind === "duration" && (
        <Choice
          label={copy.recorded}
          value={unit.recorded}
          options={(["ms", "s", "min"] as const).map(
            (id) => [id, copy.recordedAs[id]] as const,
          )}
          onChange={(recorded) => onChange({ ...unit, recorded })}
        />
      )}
      {unit.kind === "bytes" && (
        <Choice
          label={copy.shownIn}
          value={unit.shown}
          options={(["B", "KiB", "MiB", "GiB"] as const).map(
            (id) => [id, id] as const,
          )}
          onChange={(shown) => onChange({ ...unit, shown })}
        />
      )}
      {unit.kind === "currency" && (
        <>
          <FieldChoice
            {...shared}
            label={copy.currencyFrom}
            value={unit.path ?? "one"}
            use="value"
            only="string"
            first={[{ value: "one", label: copy.oneCurrency }]}
            onChange={(path) =>
              onChange({
                kind: "currency",
                minor: unit.minor,
                ...(path === "one" ? { code: "" } : { path }),
              })
            }
          />
          {!unit.path && (
            <Input
              className="w-28"
              aria-label={copy.currencyCode}
              placeholder={copy.currencyCode}
              maxLength={8}
              value={unit.code ?? ""}
              onChange={(event) =>
                onChange({ ...unit, code: event.target.value.toUpperCase() })
              }
            />
          )}
          <Choice
            label={copy.recorded}
            value={
              unit.minor === undefined ? "" : unit.minor ? "minor" : "major"
            }
            options={(["major", "minor"] as const).map(
              (id) => [id, copy.recordedAs[id]] as const,
            )}
            onChange={(id) => onChange({ ...unit, minor: id === "minor" })}
          />
        </>
      )}
      {(unit.kind === "custom" || unit.kind === "convert") && (
        <Input
          className="w-36"
          aria-label={copy.unitName}
          placeholder={copy.unitName}
          maxLength={16}
          value={unit.name}
          onChange={(event) => onChange({ ...unit, name: event.target.value })}
        />
      )}
      {unit.kind === "custom" && (
        <Choice
          label={copy.recorded}
          value={String(unit.divideBy)}
          options={SCALES.map(
            (scale) => [String(scale), scales[`by${scale}`]] as const,
          )}
          onChange={(scale) => onChange({ ...unit, divideBy: Number(scale) })}
        />
      )}
      {unit.kind === "convert" && (
        <>
          <FieldChoice
            {...shared}
            label={copy.unitFrom}
            value={unit.path}
            use="value"
            only="string"
            onChange={(path) => onChange({ ...unit, path, factors: {} })}
          />
          {from &&
            unitsConverted(from, conditions).units.map((code) => (
              <Label key={code} className="flex w-full flex-wrap gap-2">
                <span className="text-muted-foreground">
                  {formatI18nTemplate(copy.factor, {
                    from: code,
                    to: unit.name || "?",
                  })}
                </span>
                <Input
                  className="w-32"
                  inputMode="decimal"
                  value={unit.factors[code] ?? ""}
                  onChange={(event) =>
                    onChange({
                      ...unit,
                      factors: {
                        ...unit.factors,
                        [code]: event.target.value.trim(),
                      },
                    })
                  }
                />
              </Label>
            ))}
          {from && (
            <p role="note" className="w-full text-xs text-muted-foreground">
              {copy.otherUnits}
            </p>
          )}
        </>
      )}
    </>
  );
}

/** Only a total is brought to one unit, and the highest of several units is
 * not known before. */
const converts = (operation: MetricOperation, each: MetricEach | undefined) =>
  operation === "sum" && each?.keep !== "max" && each?.keep !== "min";

/** The parts of a figure that a kind of it has no use for are left out. */
function withOperation(metric: Metric, operation: MetricOperation): Metric {
  const paired = operation === "ratio" || operation === "difference";
  // What is reached is only asked where objects are counted.
  const each =
    metric.each && takesEach(operation)
      ? {
          by: metric.each.by,
          keep: metric.each.keep,
          ...(operation === "count"
            ? {
                reach: {
                  path: metric.path ?? "",
                  operator: "gte" as const,
                  value: "",
                },
              }
            : {}),
        }
      : undefined;
  return {
    operation,
    ...(each ? { each } : {}),
    conditions: metric.conditions,
    groups: metric.groups,
    unit:
      needsNumber(operation) &&
      (converts(operation, each) || metric.unit.kind !== "convert")
        ? metric.unit
        : { kind: "none" },
    ...(needsField(operation) && metric.path ? { path: metric.path } : {}),
    ...(operation === "share"
      ? {
          share: metric.share ?? {
            conditions: [{ path: "", operator: "is", values: [] }],
            base: "all",
          },
        }
      : {}),
    ...(paired
      ? {
          parts: metric.parts ?? [
            { operation: "sum" },
            { operation: operation === "ratio" ? "count" : "sum" },
          ],
        }
      : {}),
  };
}

export function MetricForm({
  metric,
  onChange,
  context,
  others,
  siteId,
  locale,
  ...shared
}: MetricFormProps) {
  const { fields, messages } = shared;
  const copy = messages.customAnalyses.metric;
  const { operation, groups } = metric;
  const field = fields.find(({ path }) => path === metric.path);
  // What an object had last may be a text, which is in no unit.
  const text = keepsText(metric, fields);
  const measured =
    (needsNumber(operation) && !text) ||
    (operation === "difference" && metric.parts?.some(readsNumber));
  const general = [
    { value: "none", label: copy.groups.none },
    ...TIMES.map((value) => ({ value, label: copy.groups[value] })),
    ...(context.pages ? [{ value: "page", label: copy.groups.page }] : []),
    { value: "source", label: copy.groups.source },
  ];
  const setPart = (index: number, next: MetricPart) => {
    const parts = index
      ? ([metric.parts![0], next] as const)
      : ([next, metric.parts![1]] as const);
    onChange({
      ...metric,
      parts,
      // Numbers of records are in no unit, and nothing would show one.
      unit:
        operation === "ratio" || parts.some(readsNumber)
          ? metric.unit
          : { kind: "none" },
    });
  };
  const setGroup = (index: number, value: string) => {
    const next = [...groups];
    next.splice(index, 1, ...groupOf(value));
    onChange({ ...metric, groups: next });
  };
  return (
    <div className="space-y-5">
      <Row label={copy.operation}>
        <Choice
          label={copy.operation}
          value={operation}
          options={METRIC_OPERATIONS.filter(
            (id) =>
              id === operation ||
              (id !== "visitors" && id !== "sessions") ||
              // A figure that no record carries would only be zero.
              context[id] !== "none",
          ).map((id) => [id, copy.operations[id]] as const)}
          onChange={(next) => onChange(withOperation(metric, next))}
        />
        {needsField(operation) && !countsEach(metric) && (
          <FieldChoice
            {...shared}
            label={copy.field}
            value={metric.path ?? ""}
            use={
              operation === "latest"
                ? "any"
                : needsNumber(operation)
                  ? "number"
                  : "value"
            }
            onChange={(path) =>
              onChange({
                ...metric,
                path,
                unit: keepsText({ operation, path }, fields)
                  ? { kind: "none" }
                  : needsNumber(operation)
                    ? suggestedUnit(path, fields)
                    : metric.unit,
              })
            }
          />
        )}
        {operation === "sum" &&
          !metric.each &&
          metric.path &&
          readsLevel(metric.path) && (
            <p role="note" className="w-full text-xs text-muted-foreground">
              {formatI18nTemplate(copy.levelHint, {
                field: fieldName(metric.path),
              })}
            </p>
          )}
        {needsNumber(operation) && !text && field?.mixed && (
          <p role="note" className="w-full text-xs text-muted-foreground">
            {formatI18nTemplate(copy.skipped, { count: field.others ?? 0 })}
          </p>
        )}
      </Row>
      {takesEach(operation) && (
        <Row label={copy.each}>
          <Each
            {...shared}
            context={context}
            metric={metric}
            onChange={(each) =>
              onChange({
                ...metric,
                each,
                unit:
                  metric.unit.kind === "convert" && !converts(operation, each)
                    ? { kind: "none" }
                    : metric.unit,
              })
            }
          />
        </Row>
      )}
      {operation === "share" && metric.share && (
        <>
          <Row label={copy.shareOf}>
            <Conditions
              {...shared}
              list={metric.share.conditions}
              onChange={(conditions) =>
                onChange({ ...metric, share: { ...metric.share!, conditions } })
              }
            />
          </Row>
          <Row label={copy.shareBase}>
            <Choice
              label={copy.shareBase}
              value={metric.share.base}
              options={[
                ["all", copy.titles.allRecords],
                ["answered", copy.titles.answered],
              ]}
              onChange={(base) =>
                onChange({ ...metric, share: { ...metric.share!, base } })
              }
            />
          </Row>
        </>
      )}
      {metric.parts?.map((part, index) => (
        <Row
          key={index}
          label={
            index === 0
              ? copy.first
              : operation === "ratio"
                ? copy.divideBy
                : copy.minus
          }
        >
          <PartEvent
            {...{ siteId, locale, messages }}
            eventKey={shared.eventKey}
            event={part.event}
            // Its fields belong to the event that it was read from.
            onChange={(event) =>
              setPart(index, {
                operation: part.operation,
                ...(event ? { event } : {}),
              })
            }
          />
          {part.event && !others[part.event] ? (
            <p role="status" className="text-sm text-muted-foreground">
              {messages.common.loading}
            </p>
          ) : (
            <Part
              {...shared}
              {...(part.event
                ? {
                    eventKey: part.event,
                    fields: others[part.event]!,
                    onField: (field: GuidedField) =>
                      shared.onField(field, part.event),
                  }
                : {})}
              part={part}
              onChange={(next) => setPart(index, next)}
            />
          )}
        </Row>
      ))}
      <Row label={copy.conditions}>
        {metric.parts?.some(({ event }) => event) && (
          <p role="note" className="w-full text-xs text-muted-foreground">
            {formatI18nTemplate(copy.ownConditions, {
              event: eventName(shared.eventKey),
            })}
          </p>
        )}
        <Conditions
          {...shared}
          list={metric.conditions}
          onChange={(conditions) => onChange({ ...metric, conditions })}
        />
      </Row>
      <Row label={copy.groupBy}>
        {[copy.groupBy, copy.groupThen]
          .slice(0, groups.length > (text ? 1 : 0) ? 2 : 1)
          .map((label, index) => (
            <FieldChoice
              {...shared}
              key={label}
              label={label}
              value={groupValue(groups[index]) || "none"}
              use="value"
              // A text is told of an object, which a field names.
              types={text ? ["string", "number"] : undefined}
              first={
                text
                  ? general.filter(({ value }) =>
                      ["none", groupValue(groups[index])].includes(value),
                    )
                  : general
              }
              taken={(value) => {
                const [group] = groupOf(value);
                const other = groups[1 - index];
                return Boolean(group && other && splitsAlike(group, other));
              }}
              onChange={(value) => setGroup(index, value)}
            />
          ))}
      </Row>
      {(measured || operation === "ratio") && !countsEach(metric) && (
        <Row label={copy.unit}>
          <Unit
            {...shared}
            unit={metric.unit}
            conditions={metric.conditions}
            kinds={
              operation === "ratio"
                ? ["none", "percent"]
                : [
                    "none",
                    "percent",
                    "duration",
                    "bytes",
                    "currency",
                    "custom",
                    ...(converts(operation, metric.each)
                      ? (["convert"] as const)
                      : []),
                  ]
            }
            onChange={(unit) => onChange({ ...metric, unit })}
          />
        </Row>
      )}
    </div>
  );
}
