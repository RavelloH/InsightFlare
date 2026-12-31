import { useId, useMemo, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Clickable } from "@insightflare/ui/clickable";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
  ResponsiveDialogTrigger,
} from "@insightflare/ui/responsive-dialog";
import { Spinner } from "@insightflare/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@insightflare/ui/tooltip";
import {
  RiAddLine,
  RiArrowLeftLine,
  RiArrowLeftSLine,
  RiArrowRightSLine,
  RiCalendarLine,
  RiCheckLine,
  RiCloseLine,
  RiDeleteBinLine,
  RiEditLine,
  RiHistoryLine,
  RiPriceTag3Line,
  RiRefreshLine,
  RiTimeLine,
} from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";

import { shortDateTimeWithSeconds } from "@/lib/dashboard/format";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import {
  annotationLocalInput,
  annotationTimeCandidates,
  annotationUtcOffset,
} from "@/lib/site-annotations/annotation-time";
import type { Annotation } from "@/lib/site-annotations/client/api";
import { useSiteAnnotationMutations } from "@/lib/site-annotations/client/mutations";
import {
  annotationManagementQueryOptions,
  type AnnotationRange,
} from "@/lib/site-annotations/client/query";

interface Props {
  userId: string;
  siteId: string;
  canManage: boolean;
  range: AnnotationRange;
  timeZone: string;
  locale: Locale;
  messages: AppMessages;
}
type Mode =
  | { kind: "list" }
  | { kind: "edit"; row?: Annotation }
  | { kind: "delete"; row: Annotation };

export { parseAnnotationDateTime } from "@/lib/site-annotations/annotation-time";

export function AnnotationEditor({
  row,
  timeZone,
  copy,
  busy,
  onBack,
  onSave,
}: {
  /** What it begins with. */
  row?: Pick<Annotation, "title" | "description" | "occurredAt">;
  timeZone: string;
  copy: AppMessages["siteAnnotations"];
  busy: boolean;
  onBack: () => void;
  onSave: (value: {
    title: string;
    description: string;
    occurredAt: number;
  }) => void;
}) {
  const id = useId();
  // Keep the editor's wall-clock zone stable while a draft is open.
  const [editorZone] = useState(timeZone);
  const [initialTime] = useState(() =>
    annotationLocalInput(row?.occurredAt ?? Date.now(), editorZone),
  );
  const [title, setTitle] = useState(row?.title ?? "");
  const [description, setDescription] = useState(row?.description ?? "");
  const [time, setTime] = useState(initialTime);
  const [chosen, setChosen] = useState<number | null>(null);
  const candidates = useMemo(
    () => annotationTimeCandidates(time, editorZone),
    [time, editorZone],
  );
  const unchanged = Boolean(row && time === initialTime && chosen === null);
  const occurredAt =
    unchanged && row
      ? row.occurredAt
      : candidates.length === 1
        ? candidates[0]
        : chosen !== null && candidates.includes(chosen)
          ? chosen
          : null;
  const ambiguous = candidates.length > 1;
  return (
    <form
      id={id}
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && title.trim() && occurredAt !== null)
          onSave({ title: title.trim(), description, occurredAt });
      }}
    >
      <div className="space-y-2">
        <Label htmlFor={id + "-title"}>{copy.name}</Label>
        <Input
          id={id + "-title"}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={120}
          required
          disabled={busy}
        />
      </div>
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={id + "-time"}>{copy.occurredAt}</Label>
          <span className="text-xs text-muted-foreground">{editorZone}</span>
        </div>
        <Input
          id={id + "-time"}
          type="datetime-local"
          value={time}
          onChange={(e) => {
            setTime(e.target.value);
            setChosen(null);
          }}
          required
          disabled={busy}
          aria-invalid={occurredAt === null}
        />
        <AutoResizer initial={false} duration={0.2}>
          <AutoTransition
            initial={false}
            duration={0.15}
            transitionKey={
              ambiguous
                ? "ambiguous"
                : occurredAt === null
                  ? "invalid"
                  : "valid"
            }
          >
            {ambiguous ? (
              <div className="space-y-2">
                <p className="text-xs text-muted-foreground">
                  {copy.ambiguousTime}
                </p>
                <div
                  role="group"
                  aria-label={copy.ambiguousTime}
                  className="flex flex-wrap gap-2"
                >
                  {candidates.map((candidate) => (
                    <Button
                      key={candidate}
                      type="button"
                      variant={
                        occurredAt !== null &&
                        Math.floor(occurredAt / 60000) ===
                          Math.floor(candidate / 60000)
                          ? "secondary"
                          : "outline"
                      }
                      aria-pressed={
                        occurredAt !== null &&
                        Math.floor(occurredAt / 60000) ===
                          Math.floor(candidate / 60000)
                      }
                      disabled={busy}
                      onClick={() => setChosen(candidate)}
                    >
                      <RiTimeLine />
                      {annotationUtcOffset(candidate, editorZone)}
                    </Button>
                  ))}
                </div>
              </div>
            ) : occurredAt === null ? (
              <p className="text-xs text-danger-text">{copy.invalidTime}</p>
            ) : null}
          </AutoTransition>
        </AutoResizer>
      </div>
      <div className="space-y-2">
        <Label htmlFor={id + "-description"}>{copy.notes}</Label>
        <textarea
          id={id + "-description"}
          className="min-h-24 w-full resize-y border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/50 disabled:opacity-50"
          value={description}
          maxLength={2000}
          onChange={(e) => setDescription(e.target.value)}
          disabled={busy}
        />
      </div>
      <ResponsiveDialogFooter className="mt-4 flex-row justify-end gap-2 border-t px-0 pt-4 pb-0">
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={onBack}
        >
          <RiArrowLeftLine />
          {copy.back}
        </Button>
        <Button
          type="submit"
          disabled={busy || !title.trim() || occurredAt === null}
        >
          {busy ? <Spinner className="size-4" /> : <RiCheckLine />}
          {copy.save}
        </Button>
      </ResponsiveDialogFooter>
    </form>
  );
}

function AnnotationManagerBody({
  userId,
  siteId,
  canManage,
  range,
  timeZone,
  locale,
  messages,
}: Props) {
  const copy = messages.siteAnnotations;
  const [mode, setMode] = useState<Mode>({ kind: "list" });
  const [all, setAll] = useState(false);
  const [openedRange] = useState(range);
  const [openedZone] = useState(timeZone);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [failed, setFailed] = useState(false);
  const cursor = cursors.at(-1) ?? null;
  const query = useQuery({
    ...annotationManagementQueryOptions(userId, siteId, {
      ...(all ? {} : openedRange),
      page: { limit: 20, cursor },
    }),
    enabled: mode.kind === "list",
  });
  const mutations = useSiteAnnotationMutations(userId, siteId);
  const busy =
    mutations.create.isPending ||
    mutations.update.isPending ||
    mutations.remove.isPending;
  function back() {
    setFailed(false);
    setMode({ kind: "list" });
  }
  function done() {
    setCursors([null]);
    back();
  }
  const listState = query.isPending
    ? "loading"
    : query.isError
      ? "error"
      : query.data?.items.length
        ? "items"
        : "empty";
  return (
    <>
      <ResponsiveDialogHeader className="shrink-0 border-b p-4 sm:p-5">
        <ResponsiveDialogTitle icon={RiPriceTag3Line}>
          {mode.kind === "edit"
            ? mode.row
              ? copy.edit
              : copy.create
            : mode.kind === "delete"
              ? copy.deleteTitle
              : copy.title}
        </ResponsiveDialogTitle>
        <ResponsiveDialogDescription>
          {copy.description}
        </ResponsiveDialogDescription>
      </ResponsiveDialogHeader>
      <ResponsiveDialogBody className="p-4 sm:p-5">
        <AutoResizer initial={false} duration={0.2}>
          <AutoTransition
            className="flow-root"
            initial={false}
            duration={0.18}
            transitionKey={
              mode.kind === "edit"
                ? "edit-" + (mode.row?.id ?? "new")
                : mode.kind
            }
          >
            {mode.kind === "list" ? (
              <div className="flex flex-col gap-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div
                    role="group"
                    aria-label={copy.title}
                    className="inline-flex border border-border p-0.5"
                  >
                    {([false, true] as const).map((value) => (
                      <Button
                        key={String(value)}
                        type="button"
                        variant={all === value ? "secondary" : "ghost"}
                        size="sm"
                        aria-pressed={all === value}
                        onClick={() => {
                          setAll(value);
                          setCursors([null]);
                        }}
                      >
                        {value ? <RiHistoryLine /> : <RiCalendarLine />}
                        {value ? copy.allHistory : copy.currentRange}
                      </Button>
                    ))}
                  </div>
                  {canManage ? (
                    <Button
                      type="button"
                      onClick={() => {
                        setFailed(false);
                        setMode({ kind: "edit" });
                      }}
                    >
                      <RiAddLine />
                      {copy.create}
                    </Button>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      {copy.readOnly}
                    </span>
                  )}
                </div>
                <AutoTransition
                  className="flow-root"
                  initial={false}
                  duration={0.15}
                  transitionKey={listState}
                >
                  {listState === "loading" ? (
                    <div
                      className="flex min-h-24 items-center justify-center text-muted-foreground"
                      role="status"
                      aria-label={copy.loading}
                    >
                      <Spinner className="size-5" />
                    </div>
                  ) : listState === "error" ? (
                    <div className="flex min-h-24 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
                      <span>{copy.loadError}</span>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => void query.refetch()}
                      >
                        <RiRefreshLine />
                        {copy.retry}
                      </Button>
                    </div>
                  ) : listState === "empty" ? (
                    <div className="flex min-h-24 flex-col items-center justify-center gap-2 border border-dashed border-border text-sm text-muted-foreground">
                      <RiPriceTag3Line className="size-5" />
                      {all ? copy.emptyAll : copy.emptyRange}
                    </div>
                  ) : (
                    <div
                      data-annotation-list=""
                      className="divide-y divide-border border border-border"
                    >
                      {query.data?.items.map((row) => (
                        <div
                          key={row.id}
                          className="flex items-start gap-3 p-3"
                        >
                          <div className="mt-0.5 shrink-0 text-muted-foreground">
                            <RiPriceTag3Line className="size-4" />
                          </div>
                          <div className="min-w-0 flex-1 space-y-1">
                            <p className="break-words text-sm font-medium">
                              {row.title}
                            </p>
                            <p className="text-xs text-muted-foreground">
                              {shortDateTimeWithSeconds(
                                locale,
                                row.occurredAt,
                                openedZone,
                                { year: "numeric" },
                              )}{" "}
                              <span className="whitespace-nowrap">
                                {annotationUtcOffset(
                                  row.occurredAt,
                                  openedZone,
                                )}
                              </span>
                            </p>
                            {row.description ? (
                              <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">
                                {row.description}
                              </p>
                            ) : null}
                          </div>
                          {canManage ? (
                            <div className="flex shrink-0 items-center gap-2">
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <Clickable
                                    className="size-6 text-muted-foreground hover:text-foreground"
                                    aria-label={copy.edit + ": " + row.title}
                                    onClick={() =>
                                      setMode({ kind: "edit", row })
                                    }
                                  >
                                    <RiEditLine className="size-4" />
                                  </Clickable>
                                </TooltipTrigger>
                                <TooltipContent>{copy.edit}</TooltipContent>
                              </Tooltip>
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <Clickable
                                    className="size-6 text-danger-text transition-colors hover:text-danger-indicator"
                                    aria-label={
                                      copy.deleteTitle + ": " + row.title
                                    }
                                    onClick={() =>
                                      setMode({ kind: "delete", row })
                                    }
                                  >
                                    <RiDeleteBinLine className="size-4" />
                                  </Clickable>
                                </TooltipTrigger>
                                <TooltipContent>
                                  {copy.deleteTitle}
                                </TooltipContent>
                              </Tooltip>
                            </div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  )}
                </AutoTransition>
                {cursors.length > 1 || query.data?.pagination.hasMore ? (
                  <div className="flex items-center justify-end gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={cursors.length === 1 || query.isFetching}
                      onClick={() =>
                        setCursors((previous) => previous.slice(0, -1))
                      }
                    >
                      <RiArrowLeftSLine />
                      {copy.previous}
                    </Button>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {cursors.length}
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={
                        !query.data?.pagination.nextCursor || query.isFetching
                      }
                      onClick={() => {
                        const next = query.data?.pagination.nextCursor;
                        if (next) setCursors((previous) => [...previous, next]);
                      }}
                    >
                      {copy.next}
                      <RiArrowRightSLine />
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : mode.kind === "edit" ? (
              <AnnotationEditor
                key={mode.row?.id ?? "new"}
                row={mode.row}
                timeZone={openedZone}
                copy={copy}
                busy={busy}
                onBack={back}
                onSave={(value) => {
                  setFailed(false);
                  const task = mode.row
                    ? mutations.update.mutateAsync({
                        id: mode.row.id,
                        input: value,
                      })
                    : mutations.create.mutateAsync(value);
                  void task.then(done, () => setFailed(true));
                }}
              />
            ) : (
              <div className="space-y-3">
                <p className="text-sm">{copy.confirmDelete}</p>
                <div className="border border-border bg-muted/30 p-3 text-sm font-medium break-words">
                  {mode.row.title}
                </div>
                <ResponsiveDialogFooter className="mt-4 flex-row justify-end gap-2 border-t px-0 pt-4 pb-0">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={back}
                  >
                    <RiCloseLine />
                    {copy.cancel}
                  </Button>
                  <Button
                    variant="destructive"
                    disabled={busy}
                    onClick={() => {
                      setFailed(false);
                      void mutations.remove
                        .mutateAsync(mode.row.id)
                        .then(done, () => setFailed(true));
                    }}
                  >
                    {busy ? (
                      <Spinner className="size-4" />
                    ) : (
                      <RiDeleteBinLine />
                    )}
                    {copy.delete}
                  </Button>
                </ResponsiveDialogFooter>
              </div>
            )}
          </AutoTransition>
        </AutoResizer>
        <AutoResizer initial={false} duration={0.2}>
          <AutoTransition
            initial={false}
            duration={0.15}
            transitionKey={failed ? "error" : "none"}
          >
            {failed ? (
              <p role="alert" className="mt-3 text-xs text-danger-text">
                {copy.saveError}
              </p>
            ) : null}
          </AutoTransition>
        </AutoResizer>
      </ResponsiveDialogBody>
    </>
  );
}

export function SiteAnnotationManager(props: Props) {
  const [open, setOpen] = useState(false);
  const copy = props.messages.siteAnnotations;
  return (
    <ResponsiveDialog open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <ResponsiveDialogTrigger asChild>
            <Clickable
              className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
              aria-label={copy.title}
            >
              <RiPriceTag3Line className="size-4" />
            </Clickable>
          </ResponsiveDialogTrigger>
        </TooltipTrigger>
        <TooltipContent>{copy.title}</TooltipContent>
      </Tooltip>
      <ResponsiveDialogContent
        className="gap-0 p-0"
        desktopClassName="max-w-lg"
        drawerClassName="max-h-[85dvh]"
      >
        {open ? (
          <AnnotationManagerBody
            key={props.userId + ":" + props.siteId}
            {...props}
          />
        ) : null}
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}
