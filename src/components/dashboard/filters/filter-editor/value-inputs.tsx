import { useDeferredValue, useEffect, useMemo, useState } from "react";
import {
  STORED_EVENT_SOURCES,
  type StoredEventSource,
} from "@insightflare/sdk-core/registry";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import {
  ResponsiveSearchablePopover as SearchablePopover,
  ResponsiveSearchablePopoverContent as SearchablePopoverContent,
  ResponsiveSearchablePopoverTrigger as SearchablePopoverTrigger,
} from "@insightflare/ui/responsive-searchable-popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Spinner } from "@insightflare/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";
import { RiArrowDownSLine } from "@remixicon/react";
import { useInfiniteQuery } from "@tanstack/react-query";

import {
  convertCanonicalTextToDisplay,
  convertDisplayTextToCanonical,
  type FilterNumberCanonicalUnit,
  type FilterNumberDisplayUnit,
  getFilterNumberDisplayUnits,
  toDisplayNumberMetadata,
} from "@/components/dashboard/filters/filter-number-units";
import type { DashboardFilterOptionKey } from "@/lib/dashboard/client/data/index";
import {
  fetchEventTypeFields,
  fetchEventTypeFieldValues,
  fetchFilterValues,
} from "@/lib/dashboard/client/data/index";
import {
  countryFilterLabel,
  countryFilterOptions,
  countryFilterSelection,
} from "@/lib/dashboard/filter-country-values";
import type { TimeWindow } from "@/lib/dashboard/query-state";
import type { EventField } from "@/lib/dashboard-api/client/edge";
import { type RegisteredFilterField } from "@/lib/filter-contract/filter-registry";
import {
  analyticsFilterRegistry,
  type FilterDocument,
  type FilterScope,
  type FilterValue,
  type FilterValueKind,
} from "@/lib/filter-contract/index";
import { resolveLocale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { isSafeField } from "@/lib/perception-search/index";
import {
  capturePerceptionGuard,
  observeLoadedDimension,
} from "@/lib/perception-search/runtime";
import { cn } from "@/lib/utils";

import {
  isSelectablePayloadFieldType,
  payloadFieldTypeLabel,
} from "./field-catalog";
import type { EditorCondition, ValueSuggestionPage } from "./model";
import {
  filterValueKey,
  filterValueText,
  LIST_OPERATORS,
  stripSuggestionFacet,
} from "./model";
export function SearchablePayloadPathInput({
  condition,
  document,
  eventName,
  messages,
  needsValue,
  onChange,
  onSelect,
  resolvedScope,
  siteId,
  window,
}: {
  condition: EditorCondition;
  document: FilterDocument;
  eventName: string | undefined;
  messages: AppMessages;
  needsValue: boolean;
  onChange: (payloadPath: string) => void;
  onSelect: (field: EventField) => void;
  resolvedScope?: FilterScope;
  siteId: string | undefined;
  window: TimeWindow | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [searchToken, setSearchToken] = useState("");
  const deferredSearchToken = useDeferredValue(searchToken);
  const canSearch = Boolean(siteId && window && resolvedScope);
  const suggestionFilters = useMemo(
    () =>
      stripSuggestionFacet(document, condition.field, condition.payloadPath),
    [condition.field, condition.payloadPath, document],
  );
  const fieldsQuery = useInfiniteQuery({
    queryKey: [
      "dashboard",
      "event-field-paths",
      siteId,
      window?.from,
      window?.to,
      window?.timeZone,
      eventName,
      resolvedScope ?? "unresolved",
      suggestionFilters,
      needsValue,
    ],
    initialPageParam: null as string | null,
    queryFn: ({ signal, pageParam }) =>
      fetchEventTypeFields(siteId!, window!, eventName, suggestionFilters, {
        limit: 100,
        cursor: pageParam,
        signal,
        resolvedScope,
      }),
    enabled: open && canSearch,
    getNextPageParam: (lastPage) =>
      lastPage.data?.pagination?.hasMore
        ? lastPage.data.pagination.nextCursor
        : undefined,
  });
  const fields = useMemo(
    () => fieldsQuery.data?.pages.flatMap((page) => page.data.items) ?? [],
    [fieldsQuery.data],
  );
  const suggestions = useMemo(() => {
    const search = deferredSearchToken.trim().toLocaleLowerCase();
    return fields
      .filter(
        (field) =>
          field.path &&
          (!needsValue || isSelectablePayloadFieldType(field.valueType)) &&
          (!search || field.path.toLocaleLowerCase().includes(search)),
      )
      .slice(0, 12);
  }, [deferredSearchToken, fields, needsValue]);
  const menuState = fieldsQuery.isFetching
    ? "loading"
    : suggestions.length > 0
      ? "suggestions"
      : "empty";

  useEffect(() => {
    if (open) setSearchToken("");
  }, [condition.field, condition.id, eventName, open]);

  return (
    <SearchablePopover open={open} onOpenChange={setOpen}>
      <SearchablePopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          className="h-8 w-full justify-between pr-2 text-xs font-normal"
        >
          <span className="min-w-0 truncate text-left">
            {condition.payloadPath || messages.filterBuilder.valueUnset}
          </span>
          <RiArrowDownSLine
            data-icon="inline-end"
            className="shrink-0 text-muted-foreground"
          />
        </Button>
      </SearchablePopoverTrigger>
      <SearchablePopoverContent
        align="start"
        sideOffset={4}
        searchValue={searchToken}
        searchPlaceholder={messages.filterBuilder.jsonPointerPlaceholder}
        searchInputProps={{ autoFocus: true, className: "font-mono" }}
        resultsMaxHeight="14rem"
        syncKey={suggestions.length}
        onSearchValueChange={(next) => {
          setSearchToken(next);
          onChange(next);
        }}
      >
        <AutoResizer className="min-h-0 flex-1" initial duration={0.18}>
          <AutoTransition transitionKey={menuState} duration={0.18}>
            {fieldsQuery.isFetching ? (
              <div className="flex min-h-10 items-center justify-center text-muted-foreground">
                <Spinner aria-label={messages.filterBuilder.valueLoading} />
              </div>
            ) : suggestions.length > 0 ? (
              <div className="pt-1">
                {suggestions.map((field) => (
                  <button
                    key={`${field.valueType}:${field.path}`}
                    type="button"
                    data-selected-item={
                      condition.payloadPath === field.path ? "true" : undefined
                    }
                    className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-xs transition-colors hover:bg-accent"
                    onClick={() => {
                      onSelect(field);
                      setSearchToken("");
                      setOpen(false);
                    }}
                  >
                    <span className="min-w-0 truncate font-mono">
                      {field.path}
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {payloadFieldTypeLabel(field.valueType, messages)}
                    </span>
                  </button>
                ))}
              </div>
            ) : null}
          </AutoTransition>
        </AutoResizer>
      </SearchablePopoverContent>
    </SearchablePopover>
  );
}
function filterNumberUnitLabel(
  unit: FilterNumberDisplayUnit,
  messages: AppMessages,
): string {
  switch (unit) {
    case "hours":
      return messages.filterBuilder.units.hours;
    case "minutes":
      return messages.filterBuilder.units.minutes;
    case "seconds":
      return messages.filterBuilder.units.seconds;
    case "milliseconds":
      return messages.filterBuilder.units.milliseconds;
    case "percent":
      return messages.filterBuilder.units.percent;
    case "per-mille":
      return messages.filterBuilder.units.perMille;
    case "px":
      return messages.filterBuilder.units.pixels;
  }
}
function defaultFilterNumberDisplayUnit(
  canonicalUnit: FilterNumberCanonicalUnit,
): FilterNumberDisplayUnit {
  switch (canonicalUnit) {
    case "ms":
      return "milliseconds";
    case "ratio":
      return "percent";
    case "px":
      return "px";
  }
}
function FilterNumberUnitSelect({
  canonicalUnit,
  disabled = false,
  displayUnit,
  messages,
  onChange,
}: {
  canonicalUnit: FilterNumberCanonicalUnit;
  disabled?: boolean;
  displayUnit: FilterNumberDisplayUnit;
  messages: AppMessages;
  onChange: (unit: FilterNumberDisplayUnit) => void;
}) {
  const units = getFilterNumberDisplayUnits(canonicalUnit);
  return (
    <Select
      value={displayUnit}
      disabled={disabled || units.length <= 1}
      onValueChange={(value) => {
        if (units.includes(value as FilterNumberDisplayUnit)) {
          onChange(value as FilterNumberDisplayUnit);
        }
      }}
    >
      <SelectTrigger
        aria-label={messages.filterBuilder.unitAriaLabel}
        className="w-full"
      >
        <SelectValue>
          {filterNumberUnitLabel(displayUnit, messages)}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        {units.map((unit) => (
          <SelectItem key={unit} value={unit}>
            {filterNumberUnitLabel(unit, messages)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
export function SearchableValueInput({
  condition,
  disabled = false,
  document,
  eventName,
  messages,
  onChange,
  onListChange,
  resolvedScope,
  siteId,
  valueKind,
  window,
}: {
  condition: EditorCondition;
  disabled?: boolean;
  document: FilterDocument;
  eventName: string | undefined;
  messages: AppMessages;
  onChange: (valueText: string) => void;
  onListChange: (values: readonly FilterValue[]) => void;
  resolvedScope?: FilterScope;
  siteId: string | undefined;
  valueKind: FilterValueKind;
  window: TimeWindow | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [searchToken, setSearchToken] = useState("");
  const deferredSearchToken = useDeferredValue(searchToken);
  const isPayload = condition.field === "event.payload";
  const isCountry = condition.field === "geo.country";
  const isEventSource = condition.field === "event.source";
  const locale = resolveLocale(messages.filterBuilder.valueLocale);
  const definition = isPayload
    ? undefined
    : (analyticsFilterRegistry.get(condition.field) as
        RegisteredFilterField | undefined);
  const suggestionMode =
    definition?.suggestionMode ?? (isPayload ? "discrete" : "none");
  const suggestionFilters = useMemo(
    () =>
      stripSuggestionFacet(document, condition.field, condition.payloadPath),
    [condition.field, condition.payloadPath, document],
  );
  const isList = LIST_OPERATORS.has(condition.operator);
  const selectedValues = isList
    ? (condition.listValues ??
      (Array.isArray(condition.value) ? condition.value : []))
    : [];
  const canSearch = Boolean(
    siteId &&
    window &&
    resolvedScope &&
    (isPayload
      ? condition.payloadPath.trim()
      : condition.field !== "event.payload"),
  );
  const suggestionsQuery = useInfiniteQuery<ValueSuggestionPage>({
    queryKey: [
      "dashboard",
      isPayload ? "event-field-values" : "filter-values",
      siteId,
      window?.from,
      window?.to,
      window?.timeZone,
      ...(isPayload
        ? [eventName, condition.payloadPath, condition.scalarKind]
        : [condition.field]),
      suggestionMode,
      isCountry ? "" : deferredSearchToken,
      resolvedScope ?? "unresolved",
      suggestionFilters,
    ],
    initialPageParam: null as string | null,
    queryFn: ({ signal, pageParam }) => {
      const observationGuard = siteId ? capturePerceptionGuard(siteId) : null;
      if (isPayload) {
        return fetchEventTypeFieldValues(
          siteId!,
          window!,
          eventName,
          condition.payloadPath,
          condition.scalarKind,
          suggestionFilters,
          {
            limit: 12,
            cursor: pageParam as string | null,
            search: deferredSearchToken,
            signal,
            resolvedScope,
          },
        ).then((result) => ({
          items: result.data.items.map((item) => ({
            value: item.value,
            occurrences: item.occurrences,
            label: String(item.value ?? ""),
          })),
          pagination: result.data.pagination,
        }));
      }
      return fetchFilterValues(
        siteId!,
        window!,
        condition.field as DashboardFilterOptionKey,
        suggestionFilters,
        {
          limit: isCountry ? 200 : 12,
          cursor: pageParam as string | null,
          search: isCountry ? "" : deferredSearchToken,
          signal,
          resolvedScope,
        },
      ).then((result) => {
        if (!signal.aborted && siteId && isSafeField(condition.field)) {
          observeLoadedDimension(
            siteId,
            condition.field,
            result.items
              .map((item) => item.value)
              .filter((value): value is string => typeof value === "string"),
            observationGuard,
          );
        }
        return { items: result.items, pagination: result.pagination };
      });
    },
    enabled:
      open &&
      canSearch &&
      !isEventSource &&
      !disabled &&
      suggestionMode !== "none",
    getNextPageParam: (lastPage) =>
      lastPage.pagination?.hasMore ? lastPage.pagination.nextCursor : undefined,
  });
  const observedSuggestions =
    suggestionsQuery.data?.pages.flatMap((page) => page.items) ?? [];
  const countryOptions = isCountry
    ? countryFilterOptions(
        locale,
        observedSuggestions,
        isList
          ? selectedValues.filter(
              (value): value is string => typeof value === "string",
            )
          : [condition.valueText],
        deferredSearchToken,
      )
    : [];
  const eventSourceLabels = messages.filterBuilder.eventSourceValues;
  const sourceToken = deferredSearchToken.trim().toLowerCase();
  const eventSourceOptions = isEventSource
    ? STORED_EVENT_SOURCES.map((value) => ({
        value,
        label: eventSourceLabels[value],
        occurrences: 0,
      })).filter(
        ({ value, label }) =>
          !sourceToken ||
          value.includes(sourceToken) ||
          label.toLowerCase().includes(sourceToken),
      )
    : [];
  const suggestions = isCountry
    ? countryOptions
    : isEventSource
      ? eventSourceOptions
      : observedSuggestions;
  const displayLabel = (value: FilterValue) =>
    isCountry && typeof value === "string"
      ? countryFilterLabel(value, locale)
      : isEventSource &&
          typeof value === "string" &&
          Object.hasOwn(eventSourceLabels, value)
        ? eventSourceLabels[value as StoredEventSource]
        : filterValueText(value);
  // Synchronous local suggestions even when the existing scoped server picker is loading.
  const inputMode =
    valueKind === "number" || condition.scalarKind === "number"
      ? "decimal"
      : undefined;
  const inputType =
    valueKind === "number" || condition.scalarKind === "number"
      ? "number"
      : valueKind === "date"
        ? "date"
        : valueKind === "datetime"
          ? "datetime-local"
          : "text";
  const numberMetadata = definition?.number;
  const numberUnit = valueKind === "number" ? definition?.unit : undefined;
  const [selectedDisplayUnit, setSelectedDisplayUnit] = useState<
    FilterNumberDisplayUnit | undefined
  >(() =>
    numberUnit ? defaultFilterNumberDisplayUnit(numberUnit) : undefined,
  );
  const displayUnit = numberUnit
    ? (selectedDisplayUnit ?? defaultFilterNumberDisplayUnit(numberUnit))
    : undefined;
  const displayMetadata = toDisplayNumberMetadata(
    numberMetadata,
    numberUnit,
    displayUnit,
  );

  useEffect(() => {
    setSelectedDisplayUnit(
      numberUnit ? defaultFilterNumberDisplayUnit(numberUnit) : undefined,
    );
  }, [condition.field, condition.id, numberUnit]);

  const displayValueText = numberUnit
    ? convertCanonicalTextToDisplay(
        condition.valueText,
        numberUnit,
        displayUnit,
      )
    : isCountry
      ? countryFilterLabel(condition.valueText, locale)
      : condition.valueText;
  const canonicalTextFromDisplay = (valueText: string) =>
    numberUnit
      ? convertDisplayTextToCanonical(valueText, displayUnit, numberUnit)
      : valueText;

  const menuState =
    !isCountry && suggestionsQuery.isFetching
      ? "loading"
      : suggestions.length > 0
        ? "suggestions"
        : "empty";

  useEffect(() => {
    if (open) setSearchToken("");
  }, [condition.id, condition.field, condition.operator, open]);

  if (!isPayload && suggestionMode === "none" && !isList) {
    return (
      <div
        className={cn(
          "grid gap-2",
          numberUnit && "sm:grid-cols-[minmax(0,2fr)_minmax(6rem,1fr)]",
        )}
      >
        <Input
          disabled={disabled}
          type={inputType}
          value={displayValueText}
          inputMode={inputMode}
          min={displayMetadata?.min ?? numberMetadata?.min}
          max={displayMetadata?.max ?? numberMetadata?.max}
          step={displayMetadata?.step ?? numberMetadata?.step}
          onChange={(event) =>
            onChange(canonicalTextFromDisplay(event.target.value))
          }
        />
        {numberUnit && displayUnit ? (
          <FilterNumberUnitSelect
            canonicalUnit={numberUnit}
            displayUnit={displayUnit}
            messages={messages}
            onChange={setSelectedDisplayUnit}
          />
        ) : null}
      </div>
    );
  }

  const addListValue = (value: FilterValue, valueIsCanonical = false) => {
    if (typeof value === "string" && !value.trim()) return;
    const canonicalValue =
      !valueIsCanonical &&
      numberUnit &&
      displayUnit &&
      typeof value === "string"
        ? Number(convertDisplayTextToCanonical(value, displayUnit, numberUnit))
        : value;
    if (
      numberUnit &&
      typeof canonicalValue === "number" &&
      !Number.isFinite(canonicalValue)
    ) {
      return;
    }
    const nextValues = selectedValues.some(
      (selected) => filterValueKey(selected) === filterValueKey(canonicalValue),
    )
      ? selectedValues
      : [...selectedValues, canonicalValue];
    onListChange(nextValues);
    setSearchToken("");
  };

  return (
    <div
      className={cn(
        "grid gap-2",
        numberUnit && "sm:grid-cols-[minmax(0,2fr)_minmax(6rem,1fr)]",
      )}
    >
      <SearchablePopover open={open} onOpenChange={setOpen}>
        <SearchablePopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            className="h-8 w-full justify-between pr-2 text-xs font-normal"
          >
            <span className="min-w-0 truncate text-left">
              {isList
                ? selectedValues
                    .map((value) =>
                      numberUnit && displayUnit
                        ? convertCanonicalTextToDisplay(
                            filterValueText(value),
                            numberUnit,
                            displayUnit,
                          )
                        : displayLabel(value),
                    )
                    .join(", ") || messages.filterBuilder.valueUnset
                : (isEventSource
                    ? displayLabel(condition.valueText)
                    : displayValueText) || messages.filterBuilder.valueUnset}
            </span>
            <RiArrowDownSLine className="shrink-0 text-muted-foreground" />
          </Button>
        </SearchablePopoverTrigger>
        <SearchablePopoverContent
          align="start"
          sideOffset={4}
          searchValue={searchToken}
          searchPlaceholder={
            isCountry
              ? messages.filterBuilder.countrySearchPlaceholder
              : isList
                ? messages.filterBuilder.valueListPlaceholder
                : messages.filterBuilder.valueSearchPlaceholder
          }
          searchInputProps={{
            autoFocus: true,
            disabled,
            type: inputType,
            inputMode,
            min: displayMetadata?.min ?? numberMetadata?.min,
            max: displayMetadata?.max ?? numberMetadata?.max,
            step: displayMetadata?.step ?? numberMetadata?.step,
            onKeyDown: (event) => {
              if (isCountry && event.key === "Enter") {
                event.preventDefault();
                const selected = countryFilterSelection(
                  countryFilterOptions(
                    locale,
                    observedSuggestions,
                    isList
                      ? selectedValues.filter(
                          (value): value is string => typeof value === "string",
                        )
                      : [condition.valueText],
                    searchToken,
                  ),
                  searchToken,
                );
                if (selected) {
                  if (isList) addListValue(selected.value, true);
                  else {
                    onChange(selected.value);
                    setOpen(false);
                  }
                }
                return;
              }
              if (isEventSource && event.key === "Enter") {
                event.preventDefault();
                const option =
                  eventSourceOptions.find(
                    ({ value, label }) =>
                      value === sourceToken ||
                      label.toLowerCase() === sourceToken,
                  ) ??
                  (eventSourceOptions.length === 1
                    ? eventSourceOptions[0]
                    : undefined);
                if (!option) return;
                if (isList) addListValue(option.value, true);
                else {
                  onChange(option.value);
                  setSearchToken("");
                  setOpen(false);
                }
                return;
              }
              if (isList && event.key === "Enter") {
                event.preventDefault();
                addListValue(searchToken);
              }
            },
          }}
          resultsMaxHeight="14rem"
          syncKey={suggestions.length}
          onSearchValueChange={(next) => {
            setSearchToken(next);
            if (!isList && !isCountry && !isEventSource)
              onChange(canonicalTextFromDisplay(next));
          }}
          header={
            isList && selectedValues.length > 0 ? (
              <div className="flex flex-wrap gap-1 border-b border-border px-2 py-1.5">
                {selectedValues.map((value) => {
                  const displayText =
                    numberUnit && displayUnit
                      ? convertCanonicalTextToDisplay(
                          filterValueText(value),
                          numberUnit,
                          displayUnit,
                        )
                      : displayLabel(value);
                  const removeValueLabel = formatI18nTemplate(
                    messages.filterBuilder.removeValue,
                    { value: displayText },
                  );

                  return (
                    <Tooltip key={filterValueKey(value)}>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          className="max-w-full truncate bg-muted px-1.5 py-0.5 text-xs hover:bg-accent"
                          aria-label={removeValueLabel}
                          onClick={() =>
                            onListChange(
                              selectedValues.filter(
                                (selected) =>
                                  filterValueKey(selected) !==
                                  filterValueKey(value),
                              ),
                            )
                          }
                        >
                          {displayText}
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>{removeValueLabel}</TooltipContent>
                    </Tooltip>
                  );
                })}
              </div>
            ) : null
          }
        >
          <AutoResizer className="min-h-0 flex-1" initial duration={0.18}>
            <AutoTransition transitionKey={menuState} duration={0.18}>
              {!isCountry && suggestionsQuery.isFetching ? (
                <div className="flex min-h-10 items-center justify-center text-muted-foreground">
                  <Spinner aria-label={messages.filterBuilder.valueLoading} />
                </div>
              ) : suggestions.length > 0 ? (
                <div className="pt-1">
                  {suggestions.map((item) => {
                    const value = item.value;
                    const label = "label" in item ? item.label : value;
                    return (
                      <button
                        key={`${typeof value}:${filterValueKey(value)}`}
                        type="button"
                        data-selected-item={
                          (
                            isList
                              ? selectedValues.some(
                                  (selected) =>
                                    filterValueKey(selected) ===
                                    filterValueKey(value),
                                )
                              : filterValueText(value) === condition.valueText
                          )
                            ? "true"
                            : undefined
                        }
                        className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-xs transition-colors hover:bg-accent"
                        onClick={() => {
                          if (isList) {
                            addListValue(value, true);
                          } else {
                            const valueText = filterValueText(value);
                            const displayText =
                              numberUnit && displayUnit
                                ? convertCanonicalTextToDisplay(
                                    valueText,
                                    numberUnit,
                                    displayUnit,
                                  )
                                : valueText;
                            onChange(valueText);
                            setSearchToken(isEventSource ? "" : displayText);
                            setOpen(false);
                          }
                        }}
                      >
                        <span className="min-w-0 truncate">
                          {isCountry
                            ? displayLabel(value)
                            : (label ?? filterValueText(value))}
                          {isCountry &&
                            typeof value === "string" &&
                            displayLabel(value) !== value && (
                              <span className="ml-2 font-mono text-muted-foreground">
                                {value}
                              </span>
                            )}
                        </span>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {isCountry
                            ? item.occurrences
                            : (item.occurrences ?? 0)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </AutoTransition>
          </AutoResizer>
        </SearchablePopoverContent>
      </SearchablePopover>
      {numberUnit && displayUnit ? (
        <FilterNumberUnitSelect
          canonicalUnit={numberUnit}
          displayUnit={displayUnit}
          messages={messages}
          onChange={setSelectedDisplayUnit}
        />
      ) : null}
    </div>
  );
}
export function RangeValueInput({
  condition,
  disabled = false,
  inputMode,
  messages,
  numberMetadata,
  numberUnit,
  onChange,
}: {
  condition: EditorCondition;
  disabled?: boolean;
  inputMode?: "decimal";
  messages: AppMessages;
  numberMetadata?: RegisteredFilterField["number"];
  numberUnit?: FilterNumberCanonicalUnit;
  onChange: (valueText: string) => void;
}) {
  const [lower = "", upper = ""] = condition.valueText.split(",", 2);
  const [selectedDisplayUnit, setSelectedDisplayUnit] = useState<
    FilterNumberDisplayUnit | undefined
  >(() =>
    numberUnit ? defaultFilterNumberDisplayUnit(numberUnit) : undefined,
  );
  const displayUnit = numberUnit
    ? (selectedDisplayUnit ?? defaultFilterNumberDisplayUnit(numberUnit))
    : undefined;
  const displayMetadata = toDisplayNumberMetadata(
    numberMetadata,
    numberUnit,
    displayUnit,
  );
  useEffect(() => {
    setSelectedDisplayUnit(
      numberUnit ? defaultFilterNumberDisplayUnit(numberUnit) : undefined,
    );
  }, [condition.field, condition.id, numberUnit]);
  const displayLower =
    numberUnit && displayUnit
      ? convertCanonicalTextToDisplay(lower, numberUnit, displayUnit)
      : lower.trim();
  const displayUpper =
    numberUnit && displayUnit
      ? convertCanonicalTextToDisplay(upper, numberUnit, displayUnit)
      : upper.trim();
  const updateEndpoint = (index: 0 | 1, value: string) => {
    const canonicalValue =
      numberUnit && displayUnit
        ? convertDisplayTextToCanonical(value, displayUnit, numberUnit)
        : value;
    onChange(
      index === 0
        ? `${canonicalValue}, ${upper.trim()}`
        : `${lower.trim()}, ${canonicalValue}`,
    );
  };
  return (
    <div className="grid min-w-0 gap-2">
      <Input
        disabled={disabled}
        type={numberMetadata ? "number" : undefined}
        value={displayLower}
        inputMode={inputMode}
        min={displayMetadata?.min ?? numberMetadata?.min}
        max={displayMetadata?.max ?? numberMetadata?.max}
        step={displayMetadata?.step ?? numberMetadata?.step}
        placeholder={messages.filterBuilder.rangeStartPlaceholder}
        onChange={(event) => updateEndpoint(0, event.target.value)}
      />
      <Input
        disabled={disabled}
        type={numberMetadata ? "number" : undefined}
        value={displayUpper}
        inputMode={inputMode}
        min={displayMetadata?.min ?? numberMetadata?.min}
        max={displayMetadata?.max ?? numberMetadata?.max}
        step={displayMetadata?.step ?? numberMetadata?.step}
        placeholder={messages.filterBuilder.rangeEndPlaceholder}
        onChange={(event) => updateEndpoint(1, event.target.value)}
      />
      {numberUnit && displayUnit ? (
        <FilterNumberUnitSelect
          canonicalUnit={numberUnit}
          displayUnit={displayUnit}
          messages={messages}
          onChange={setSelectedDisplayUnit}
        />
      ) : null}
    </div>
  );
}
