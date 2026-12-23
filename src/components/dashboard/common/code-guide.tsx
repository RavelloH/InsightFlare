import { Button } from "@insightflare/ui/button";
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { Disclosure } from "@insightflare/ui/disclosure";
import { OverlayScrollbar } from "@insightflare/ui/overlay-scrollbar";
import { type RemixiconComponentType, RiFileCopyLine } from "@remixicon/react";

import {
  HighlightedCode,
  type HighlightedCodeLanguage,
} from "@/components/code/highlighted-code";
import { cn } from "@/lib/utils";

export interface CodeGuideTopic {
  readonly icon: RemixiconComponentType;
  readonly title: string;
  readonly description: string;
  readonly notes: readonly string[];
  readonly samples: readonly {
    readonly code: string;
    readonly language: HighlightedCodeLanguage;
  }[];
}

/** Folded topics with code to copy. */
export function CodeGuide({
  className,
  icon: Icon,
  title,
  description,
  copyLabel,
  topics,
  onCopy,
}: {
  readonly className?: string;
  readonly icon: RemixiconComponentType;
  readonly title: string;
  readonly description: string;
  readonly copyLabel: string;
  readonly topics: readonly CodeGuideTopic[];
  readonly onCopy: (code: string) => void;
}) {
  return (
    <Card className={cn("gap-4 pb-0", className)}>
      <CardHeader>
        <CardTitle className="inline-flex items-center gap-2">
          <Icon className="size-4" />
          {title}
        </CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <div>
        {topics.map((topic) => (
          <Disclosure
            key={topic.title}
            triggerClassName="px-4"
            contentClassName="px-4"
            title={
              <span className="block space-y-1">
                <span className="flex items-center gap-2 text-sm">
                  <topic.icon className="size-4 shrink-0" />
                  {topic.title}
                </span>
                <span className="block font-normal text-muted-foreground">
                  {topic.description}
                </span>
              </span>
            }
          >
            {topic.samples.map(({ code, language }) => (
              <div
                key={code}
                className="flex items-start gap-2 border bg-muted/30 p-3"
              >
                <OverlayScrollbar
                  axis="horizontal"
                  className="min-w-0 flex-1 text-foreground"
                  contentClassName="w-max min-w-full"
                >
                  <HighlightedCode
                    source={code}
                    language={language}
                    className="font-mono whitespace-pre"
                  />
                </OverlayScrollbar>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="-my-1"
                  aria-label={copyLabel}
                  onClick={() => onCopy(code)}
                >
                  <RiFileCopyLine />
                </Button>
              </div>
            ))}
            {topic.notes.map((note) => (
              <p key={note}>{note}</p>
            ))}
          </Disclosure>
        ))}
      </div>
    </Card>
  );
}
