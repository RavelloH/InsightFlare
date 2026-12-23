import { Button } from "@insightflare/ui/button";
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { Disclosure } from "@insightflare/ui/disclosure";
import { OverlayScrollbar } from "@insightflare/ui/overlay-scrollbar";
import {
  RiBugLine,
  RiFileCopyLine,
  RiFilter3Line,
  RiFlashlightLine,
  RiLinksLine,
  RiPlugLine,
  RiShieldCheckLine,
  RiTerminalBoxLine,
  RiUserLine,
} from "@remixicon/react";

import {
  HighlightedCode,
  type HighlightedCodeLanguage,
} from "@/components/code/highlighted-code";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";

/** Runnable as is: only names and values need replacing. */
export const SDK_EXAMPLES = {
  events: `insightflare.track("signup", { plan: "pro" });
insightflare.trackOnce("pricing_viewed");
insightflare.setGlobalProperties({ theme: "dark" });`,
  identify: `insightflare.identify("user_123", { name: "Alice" });`,
  reset: `insightflare.reset();`,
  consent: `window.insightflareOptions = { mode: "pending" };`,
  accept: `insightflare.setMode("active");`,
  decline: `insightflare.setMode("disabled");`,
  beforeSend: `window.insightflareOptions = {
  beforeSend(record) {
    if (record.context.pathname.startsWith("/admin")) return null;
    return record;
  },
};`,
  transformUrl: `window.insightflareOptions = {
  transformUrl(url) {
    url.pathname = url.pathname.replace(/^\\/orders\\/\\d+/, "/orders/:id");
    return url;
  },
};`,
  disable: `window.insightflareOptions = {
  disable: ["outbound", "vitals"],
};`,
  debug: `insightflare.debug();`,
} as const;

export function SdkGuide({
  copy,
  script,
  onCopy,
}: {
  copy: AppMessages["siteSettings"];
  /** The site's install script, empty until it is known. */
  script: string;
  onCopy: (code: string) => void;
}) {
  const guide = copy.sdkGuide;
  // Shown with the install script, since options must come before it.
  const beforeScript = (code: string) =>
    `<script>\n${code.replace(/^/gm, "  ")}\n</script>${script && `\n${script}`}`;
  const topics: {
    icon: typeof RiBugLine;
    title: string;
    description: string;
    notes: string[];
    samples: { code: string; language: HighlightedCodeLanguage }[];
  }[] = [
    {
      ...guide.events,
      icon: RiFlashlightLine,
      notes: [guide.events.usage, guide.ready],
      samples: [{ code: SDK_EXAMPLES.events, language: "javascript" }],
    },
    {
      ...guide.identify,
      icon: RiUserLine,
      notes: [guide.identify.usage],
      samples: [
        { code: SDK_EXAMPLES.identify, language: "javascript" },
        { code: SDK_EXAMPLES.reset, language: "javascript" },
      ],
    },
    {
      ...guide.consent,
      icon: RiShieldCheckLine,
      notes: [
        guide.consent.usage,
        formatI18nTemplate(guide.consent.deferred, {
          plugin: copy.plugins.labels.deferred,
        }),
        guide.options,
      ],
      samples: [
        { code: beforeScript(SDK_EXAMPLES.consent), language: "html" },
        { code: SDK_EXAMPLES.accept, language: "javascript" },
        { code: SDK_EXAMPLES.decline, language: "javascript" },
      ],
    },
    {
      ...guide.beforeSend,
      icon: RiFilter3Line,
      notes: [guide.beforeSend.usage, guide.options],
      samples: [
        { code: beforeScript(SDK_EXAMPLES.beforeSend), language: "html" },
      ],
    },
    {
      ...guide.transformUrl,
      icon: RiLinksLine,
      notes: [
        formatI18nTemplate(guide.transformUrl.required, {
          section: copy.sections.collection.title,
          setting: copy.pageUrlHookLabel,
        }),
        guide.transformUrl.usage,
        guide.options,
      ],
      samples: [
        { code: beforeScript(SDK_EXAMPLES.transformUrl), language: "html" },
      ],
    },
    {
      ...guide.disable,
      icon: RiPlugLine,
      notes: [
        formatI18nTemplate(guide.disable.usage, {
          section: copy.plugins.title,
        }),
        guide.options,
      ],
      samples: [{ code: beforeScript(SDK_EXAMPLES.disable), language: "html" }],
    },
    {
      ...guide.debug,
      icon: RiBugLine,
      notes: [
        formatI18nTemplate(guide.debug.usage, {
          plugin: copy.plugins.labels.debug,
        }),
      ],
      samples: [{ code: SDK_EXAMPLES.debug, language: "javascript" }],
    },
  ];

  return (
    <Card className="gap-4 pb-0 lg:col-span-2">
      <CardHeader>
        <CardTitle className="inline-flex items-center gap-2">
          <RiTerminalBoxLine className="size-4" />
          {guide.title}
        </CardTitle>
        <CardDescription>{guide.description}</CardDescription>
      </CardHeader>
      <div>
        {topics.map(({ icon: Icon, title, description, notes, samples }) => (
          <Disclosure
            key={title}
            triggerClassName="px-4"
            contentClassName="px-4"
            title={
              <span className="block space-y-1">
                <span className="flex items-center gap-2 text-sm">
                  <Icon className="size-4 shrink-0" />
                  {title}
                </span>
                <span className="block font-normal text-muted-foreground">
                  {description}
                </span>
              </span>
            }
          >
            {samples.map(({ code, language }) => (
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
                  aria-label={guide.copy}
                  onClick={() => onCopy(code)}
                >
                  <RiFileCopyLine />
                </Button>
              </div>
            ))}
            {notes.map((note) => (
              <p key={note}>{note}</p>
            ))}
          </Disclosure>
        ))}
      </div>
    </Card>
  );
}
