import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { RiCloseLine } from "@remixicon/react";

import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import type { SessionPathPosition } from "@/lib/session-paths/report";

import { pathNodeLabel } from "./path-anchor-picker";

/** Which sessions the page is limited to, and what is left out of their
 * paths. Takes no room without conditions. */
export function PathConditions({
  messages,
  through,
  exclude,
  stepLabel,
  endLabel,
  onThrough,
  onExclude,
  onClear,
}: {
  readonly messages: AppMessages;
  readonly through: readonly SessionPathPosition[];
  readonly exclude: readonly string[];
  readonly stepLabel: (step: number) => string;
  /** Where paths are over. */
  readonly endLabel: string;
  readonly onThrough: (through: readonly SessionPathPosition[]) => void;
  readonly onExclude: (exclude: readonly string[]) => void;
  readonly onClear: () => void;
}) {
  const labels = messages.sessionPaths;
  const groups = [
    {
      title: labels.onlyThrough,
      items: through.map((position) => ({
        key: `${position.step}`,
        label: `${stepLabel(position.step)}: ${
          position.node === null ? endLabel : pathNodeLabel(position.node)
        }`,
        remove: () => onThrough(through.filter((item) => item !== position)),
      })),
    },
    {
      title: labels.excluded,
      items: exclude.map((node) => ({
        key: node,
        label: pathNodeLabel(node),
        remove: () => onExclude(exclude.filter((item) => item !== node)),
      })),
    },
  ].filter(({ items }) => items.length);
  return (
    <AutoResizer initial={false} duration={0.2}>
      <AutoTransition
        initial={false}
        duration={0.15}
        transitionKey={JSON.stringify([through, exclude])}
      >
        {groups.length ? (
          // The first gap belongs here, so that it goes with the rest.
          <div className="pt-3">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border px-3 py-2 text-xs">
              {groups.map(({ title, items }) => (
                <div
                  key={title}
                  className="flex min-w-0 flex-wrap items-center gap-2"
                >
                  <span className="text-muted-foreground">{title}</span>
                  {items.map(({ key, label, remove }) => (
                    <Button
                      key={key}
                      type="button"
                      variant="outline"
                      size="sm"
                      className="max-w-72 font-normal"
                      title={label}
                      aria-label={formatI18nTemplate(labels.removeCondition, {
                        name: label,
                      })}
                      onClick={remove}
                    >
                      <span className="min-w-0 truncate">{label}</span>
                      <RiCloseLine
                        data-icon="inline-end"
                        className="shrink-0 text-muted-foreground"
                      />
                    </Button>
                  ))}
                </div>
              ))}
              {through.length + exclude.length > 1 ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="ml-auto text-muted-foreground"
                  onClick={onClear}
                >
                  {labels.clearConditions}
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </AutoTransition>
    </AutoResizer>
  );
}
