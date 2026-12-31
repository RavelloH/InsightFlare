import type { FormEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogClose,
  ResponsiveDialogContent,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@insightflare/ui/responsive-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Spinner } from "@insightflare/ui/spinner";
import { RiAddLine, RiCloseLine, RiSave3Line } from "@remixicon/react";
import { Reorder } from "motion/react";

import type { TimeWindow } from "@/lib/dashboard/query-state";
import type {
  FunnelDefinition,
  FunnelStep,
} from "@/lib/dashboard-api/client/edge";
import type { AppMessages } from "@/lib/i18n/messages";

import { FunnelStepFilterDialog } from "./funnel-step-filter-dialog";
import { FunnelStepRow } from "./funnel-step-row";
const MAX_STEPS = 10;
const HOUR_MS = 60 * 60 * 1_000;
const WINDOW_OPTIONS = [
  ["1h", HOUR_MS, "oneHour"],
  ["1d", 24 * HOUR_MS, "oneDay"],
  ["7d", 7 * 24 * HOUR_MS, "sevenDays"],
  ["30d", 30 * 24 * HOUR_MS, "thirtyDays"],
] as const;
type VisitorWindowMode = (typeof WINDOW_OPTIONS)[number][0] | "custom";
function newStep(index: number): FunnelStep {
  return {
    id: `step-${Date.now()}-${index}`,
    filterDsl: "",
  };
}
function windowModeFromMs(value: number | null): VisitorWindowMode {
  if (value === null) return "7d";

  return (
    WINDOW_OPTIONS.find(([, milliseconds]) => milliseconds === value)?.[0] ??
    "custom"
  );
}
function windowMsFromMode(
  mode: VisitorWindowMode,
  customWindowHours: string,
): number | null {
  if (mode === "custom") {
    const hours = Number(customWindowHours);
    return Number.isFinite(hours) && hours > 0 ? hours * HOUR_MS : null;
  }
  return WINDOW_OPTIONS.find(([value]) => value === mode)?.[1] ?? null;
}
function stepsFrom(funnel?: FunnelDefinition): FunnelStep[] {
  return funnel?.steps.map((step) => ({ ...step })) ?? [newStep(0), newStep(1)];
}
/** What the editor of a new funnel starts with. */
export interface FunnelDraft {
  readonly name: string;
  readonly progressionScope?: "session" | "visitor";
  readonly conversionWindowMs?: number | null;
  readonly steps: readonly FunnelStep[];
  /** Shown above the steps. */
  readonly notes: readonly string[];
}
export function FunnelEditor({
  open,
  funnel,
  draft,
  labels,
  messages,
  siteId,
  window,
  submitting,
  onOpenChange,
  onSubmit,
}: {
  readonly open: boolean;
  readonly funnel?: FunnelDefinition | null;
  /** Has to stay the same while the editor is open. */
  readonly draft?: FunnelDraft | null;
  readonly labels: AppMessages["funnels"];
  readonly messages: AppMessages;
  readonly siteId: string;
  readonly window: TimeWindow;
  readonly submitting: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSubmit: (input: {
    name: string;
    progressionScope: "session" | "visitor";
    conversionWindowMs: number | null;
    steps: FunnelStep[];
  }) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"session" | "visitor">("session");
  const [conversionWindowMs, setConversionWindowMs] = useState<number | null>(
    null,
  );
  const [windowMode, setWindowMode] = useState<VisitorWindowMode>("7d");
  const [customWindowHours, setCustomWindowHours] = useState("");
  const [steps, setSteps] = useState<FunnelStep[]>(stepsFrom());
  const [newStepId, setNewStepId] = useState<string | null>(null);
  const [filterStepId, setFilterStepId] = useState<string | null>(null);
  const filterStepIdRef = useRef<string | null>(null);
  const filterDismissGuardRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    setName(funnel?.name ?? draft?.name ?? "");
    const start = funnel ?? draft;
    const nextWindowMs = start?.conversionWindowMs ?? null;
    setScope(start?.progressionScope ?? "session");
    setConversionWindowMs(nextWindowMs);
    const nextWindowMode = windowModeFromMs(nextWindowMs);
    setWindowMode(nextWindowMode);
    if (nextWindowMode === "custom" && nextWindowMs) {
      setCustomWindowHours(String(nextWindowMs / HOUR_MS));
    } else {
      setCustomWindowHours("");
    }
    setSteps(
      funnel || !draft
        ? stepsFrom(funnel ?? undefined)
        : draft.steps.map((step) => ({ ...step })),
    );
    setNewStepId(null);
    filterStepIdRef.current = null;
    filterDismissGuardRef.current = false;
    setFilterStepId(null);
  }, [draft, funnel, open]);

  const closeFilterDialog = () => {
    filterDismissGuardRef.current = true;
    filterStepIdRef.current = null;
    setFilterStepId(null);
    globalThis.setTimeout(() => {
      filterDismissGuardRef.current = false;
    }, 0);
  };

  const valid =
    name.trim().length > 0 &&
    steps.length >= 2 &&
    steps.length <= MAX_STEPS &&
    steps.every((step) => step.filterDsl.trim().length > 0) &&
    (scope === "session" ||
      (conversionWindowMs !== null &&
        Number.isFinite(conversionWindowMs) &&
        conversionWindowMs > 0));

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!valid) return;
    await onSubmit({
      name: name.trim(),
      progressionScope: scope,
      conversionWindowMs: scope === "visitor" ? conversionWindowMs : null,
      steps,
    });
  };

  const activeFilterStep =
    steps.find((step) => step.id === filterStepId) ?? null;

  return (
    <>
      <ResponsiveDialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && (filterStepId || filterStepIdRef.current)) {
            return;
          }
          onOpenChange(nextOpen);
        }}
      >
        <ResponsiveDialogContent
          desktopClassName="max-w-xl"
          onPointerDownOutside={(event) => {
            if (
              filterStepId ||
              filterStepIdRef.current ||
              filterDismissGuardRef.current
            ) {
              event.preventDefault();
            }
          }}
          onInteractOutside={(event) => {
            if (
              filterStepId ||
              filterStepIdRef.current ||
              filterDismissGuardRef.current
            ) {
              event.preventDefault();
            }
          }}
        >
          <form
            onSubmit={submit}
            className="flex min-h-0 flex-1 flex-col gap-4"
          >
            <ResponsiveDialogHeader>
              <ResponsiveDialogTitle icon={RiSave3Line}>
                {funnel ? labels.editTitle : labels.createTitle}
              </ResponsiveDialogTitle>
            </ResponsiveDialogHeader>
            <ResponsiveDialogBody>
              <div className="min-h-max min-w-0 space-y-3">
                <div className="space-y-1.5">
                  <label htmlFor="funnel-name" className="text-sm font-medium">
                    {labels.nameLabel}
                  </label>
                  <Input
                    id="funnel-name"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    placeholder={labels.namePlaceholder}
                  />
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="min-w-0 space-y-1.5">
                    <label className="text-sm font-medium">
                      {labels.progression}
                    </label>
                    <Select
                      value={scope}
                      onValueChange={(value) => {
                        const nextScope = value as typeof scope;
                        setScope(nextScope);
                        setConversionWindowMs(
                          nextScope === "visitor"
                            ? windowMsFromMode(windowMode, customWindowHours)
                            : null,
                        );
                      }}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="session">
                          {labels.sessions}
                        </SelectItem>
                        <SelectItem value="visitor">
                          {labels.visitors}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <AutoResizer
                    initial={false}
                    className="min-w-0"
                    duration={0.2}
                  >
                    {scope === "visitor" ? (
                      <div className="min-w-0 space-y-1.5">
                        <label className="text-sm font-medium">
                          {labels.conversionWindow}
                        </label>
                        <Select
                          value={windowMode}
                          onValueChange={(value) => {
                            const nextMode = value as VisitorWindowMode;
                            setWindowMode(nextMode);
                            if (nextMode === "custom") {
                              setCustomWindowHours("");
                              setConversionWindowMs(null);
                              return;
                            }
                            setConversionWindowMs(
                              windowMsFromMode(nextMode, customWindowHours),
                            );
                          }}
                        >
                          <SelectTrigger className="w-full">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {WINDOW_OPTIONS.map(([value, , key]) => (
                              <SelectItem key={value} value={value}>
                                {labels[key]}
                              </SelectItem>
                            ))}
                            <SelectItem value="custom">
                              {labels.custom}
                            </SelectItem>
                          </SelectContent>
                        </Select>
                        <AutoResizer initial={false} duration={0.18}>
                          {windowMode === "custom" ? (
                            <Input
                              type="number"
                              min="0.001"
                              step="0.001"
                              value={customWindowHours}
                              aria-label={labels.customWindowHours}
                              className="w-full"
                              placeholder={labels.customWindowHours}
                              onChange={(event) => {
                                const value = event.target.value;
                                setCustomWindowHours(value);
                                const hours = Number(value);
                                setConversionWindowMs(
                                  Number.isFinite(hours) && hours > 0
                                    ? hours * HOUR_MS
                                    : null,
                                );
                              }}
                            />
                          ) : null}
                        </AutoResizer>
                      </div>
                    ) : null}
                  </AutoResizer>
                </div>
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <p className="text-sm font-medium">{labels.stepsLabel}</p>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={steps.length >= MAX_STEPS}
                      onClick={() => {
                        const step = newStep(steps.length);
                        setNewStepId(step.id);
                        setSteps((current) => [...current, step]);
                      }}
                    >
                      <RiAddLine data-icon="inline-start" /> {labels.addStep}
                    </Button>
                  </div>
                  {draft?.notes.map((note) => (
                    <p key={note} className="text-xs text-muted-foreground">
                      {note}
                    </p>
                  ))}
                  <AutoResizer initial={false} duration={0.2}>
                    <Reorder.Group axis="y" values={steps} onReorder={setSteps}>
                      {steps.map((step, index) => (
                        <FunnelStepRow
                          key={step.id}
                          step={step}
                          index={index}
                          total={steps.length}
                          animateIn={step.id === newStepId}
                          onChange={(patch) =>
                            setSteps((current) =>
                              current.map((item) =>
                                item.id === step.id
                                  ? { ...item, ...patch }
                                  : item,
                              ),
                            )
                          }
                          onDelete={() =>
                            setSteps((current) =>
                              current.filter((item) => item.id !== step.id),
                            )
                          }
                          onFilter={() => {
                            filterStepIdRef.current = step.id;
                            filterDismissGuardRef.current = false;
                            setFilterStepId(step.id);
                          }}
                          labels={labels}
                        />
                      ))}
                    </Reorder.Group>
                  </AutoResizer>
                </div>
              </div>
            </ResponsiveDialogBody>
            <ResponsiveDialogFooter>
              <ResponsiveDialogClose asChild>
                <Button type="button" variant="outline" disabled={submitting}>
                  <RiCloseLine data-icon="inline-start" /> {labels.cancel}
                </Button>
              </ResponsiveDialogClose>
              <Button type="submit" disabled={!valid || submitting}>
                {submitting ? <Spinner /> : <RiSave3Line />}
                {funnel ? labels.saveEdit : labels.save}
              </Button>
            </ResponsiveDialogFooter>
          </form>
        </ResponsiveDialogContent>
      </ResponsiveDialog>
      <FunnelStepFilterDialog
        open={Boolean(activeFilterStep)}
        filterDsl={activeFilterStep?.filterDsl ?? ""}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) closeFilterDialog();
        }}
        onApply={(filterDsl) => {
          if (!activeFilterStep) return;
          setSteps((current) =>
            current.map((step) =>
              step.id === activeFilterStep.id ? { ...step, filterDsl } : step,
            ),
          );
          closeFilterDialog();
        }}
        labels={labels}
        messages={messages}
        siteId={siteId}
        window={window}
      />
    </>
  );
}
