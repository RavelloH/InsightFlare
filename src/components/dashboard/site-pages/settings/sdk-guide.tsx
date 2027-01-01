import {
  RiBugLine,
  RiFilter3Line,
  RiFlashlightLine,
  RiLinksLine,
  RiPlugLine,
  RiShieldCheckLine,
  RiTerminalBoxLine,
  RiUserLine,
} from "@remixicon/react";

import {
  CodeGuide,
  type CodeGuideTopic,
} from "@/components/dashboard/common/code-guide";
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
  const requires = (setting: string) =>
    formatI18nTemplate(guide.required, {
      section: copy.sections.collection.title,
      setting,
    });
  const topics: CodeGuideTopic[] = [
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
      notes: [
        requires(copy.beforeSendLabel),
        guide.beforeSend.usage,
        guide.options,
      ],
      samples: [
        { code: beforeScript(SDK_EXAMPLES.beforeSend), language: "html" },
      ],
    },
    {
      ...guide.transformUrl,
      icon: RiLinksLine,
      notes: [
        requires(copy.pageUrlHookLabel),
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
    <CodeGuide
      className="lg:col-span-2"
      icon={RiTerminalBoxLine}
      title={guide.title}
      description={guide.description}
      copyLabel={guide.copy}
      topics={topics}
      onCopy={onCopy}
    />
  );
}
