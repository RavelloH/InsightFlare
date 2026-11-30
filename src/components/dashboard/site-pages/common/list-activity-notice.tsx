import { AnimatedNumber } from "@insightflare/ui/animated-number";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Spinner } from "@insightflare/ui/spinner";
import { RiRefreshLine } from "@remixicon/react";

import type { AppMessages } from "@/lib/i18n/messages";

interface ListActivityNoticeProps {
  messages: AppMessages["realtime"];
  kind: "visitor" | "session" | "event";
  enabled: boolean;
  count: number;
  unknown: boolean;
  refreshing: boolean;
  fetching: boolean;
  refreshError: unknown;
  onRefresh: () => void;
}

/** Inline action inside the existing table card; no separate surface. */
export function ListActivityNotice({
  messages,
  kind,
  enabled,
  count,
  unknown,
  refreshing,
  fetching,
  refreshError,
  onRefresh,
}: ListActivityNoticeProps) {
  const visible =
    enabled && (count > 0 || unknown || refreshing || Boolean(refreshError));
  const template =
    kind === "visitor"
      ? messages.listVisitorsActivity
      : kind === "session"
        ? messages.listSessionsActivity
        : messages.listEventsActivity;
  const [beforeCount, afterCount = ""] = template.split("{count}", 2);
  const state = refreshing ? "refreshing" : unknown ? "unknown" : "activity";
  return (
    <AutoResizer initial={false} duration={0.24}>
      <AutoTransition
        initial={false}
        type="fade"
        duration={0.16}
        transitionKey={visible ? "shown" : "empty"}
        presenceMode="wait"
      >
        {visible ? (
          <div
            data-slot="list-activity-notice"
            className="border-b border-border"
          >
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-[var(--analytics-list-row-content-height,2.5rem)] w-full justify-center whitespace-normal rounded-none px-4 py-0 text-center font-normal text-muted-foreground hover:bg-muted/50 hover:text-foreground disabled:opacity-100"
              disabled={refreshing || fetching}
              onClick={onRefresh}
              aria-busy={refreshing}
            >
              <span role="status" aria-live="polite" className="min-w-0 w-full">
                <AutoTransition
                  as="span"
                  type="fade"
                  duration={0.15}
                  initial={false}
                  transitionKey={state}
                  className="inline-flex min-w-0 max-w-full items-center justify-center gap-2 align-middle"
                >
                  {refreshing ? (
                    <>
                      <Spinner
                        aria-hidden="true"
                        className="size-3.5 shrink-0 motion-reduce:animate-none"
                        data-slot="list-activity-spinner"
                      />
                      <span>{messages.listRefreshing}</span>
                    </>
                  ) : (
                    <>
                      <RiRefreshLine
                        aria-hidden="true"
                        className="size-3.5 shrink-0"
                        data-slot="list-activity-icon"
                      />
                      <span className="min-w-0 break-words">
                        {unknown ? (
                          messages.listActivityUnknown
                        ) : (
                          <>
                            {beforeCount}
                            <AnimatedNumber
                              value={Math.min(count, 99)}
                              suffix={count > 99 ? "+" : undefined}
                              format={{ useGrouping: false }}
                              continuous
                              className="tabular-nums"
                            />
                            {afterCount}
                          </>
                        )}
                        <span
                          aria-hidden="true"
                          className="mx-1.5 text-muted-foreground/60"
                        >
                          ·
                        </span>
                        <span className="font-medium text-foreground">
                          {messages.listRefresh}
                        </span>
                      </span>
                    </>
                  )}
                </AutoTransition>
              </span>
            </Button>
            <AutoResizer initial={false} duration={0.2}>
              <AutoTransition
                initial={false}
                type="fade"
                duration={0.15}
                transitionKey={refreshError ? "error" : "empty"}
              >
                {refreshError ? (
                  <p
                    role="alert"
                    className="px-4 pb-2 text-center text-xs text-danger-text"
                  >
                    {messages.listRefreshError}
                  </p>
                ) : null}
              </AutoTransition>
            </AutoResizer>
          </div>
        ) : null}
      </AutoTransition>
    </AutoResizer>
  );
}
