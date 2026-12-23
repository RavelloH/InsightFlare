import type { ComponentType } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import {
  RiAlertLine,
  RiFilter3Line,
  RiPlugLine,
  RiSettings3Line,
  RiShieldCheckLine,
} from "@remixicon/react";

import type { AppMessages } from "@/lib/i18n/messages";
import Link from "@/lib/router";
import { cn } from "@/lib/utils";

import { SETTINGS_SECTIONS, type SettingsSectionId } from "./settings-draft";

const icons: Record<
  SettingsSectionId,
  ComponentType<{ className?: string }>
> = {
  basic: RiSettings3Line,
  collection: RiShieldCheckLine,
  plugins: RiPlugLine,
  rules: RiFilter3Line,
  danger: RiAlertLine,
};

/** A list beside the content on wide screens, a menu above it on phones. */
export function SettingsNav({
  current,
  dirty,
  href,
  onSelect,
  copy,
}: {
  current: SettingsSectionId;
  dirty: Partial<Record<SettingsSectionId, boolean>>;
  href: (section: SettingsSectionId) => string;
  onSelect: (section: SettingsSectionId) => void;
  copy: AppMessages["siteSettings"];
}) {
  const titles: Record<SettingsSectionId, string> = {
    basic: copy.sections.basic.title,
    collection: copy.sections.collection.title,
    plugins: copy.plugins.title,
    rules: copy.sections.rules.title,
    danger: copy.sections.danger.title,
  };
  const items = SETTINGS_SECTIONS.map((section) => {
    const Icon = icons[section];
    return {
      section,
      content: (
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <Icon className="size-4 shrink-0" />
          <span className="truncate">{titles[section]}</span>
          {dirty[section] && (
            <span className="size-1.5 shrink-0 bg-warning-text">
              <span className="sr-only">{copy.unsaved.message}</span>
            </span>
          )}
        </span>
      ),
    };
  });
  return (
    <>
      <div className="lg:hidden">
        <Select
          value={current}
          onValueChange={(value) => onSelect(value as SettingsSectionId)}
        >
          <SelectTrigger className="w-full" aria-label={copy.sections.nav}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {items.map(({ section, content }) => (
              <SelectItem key={section} value={section}>
                {content}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <nav
        aria-label={copy.sections.nav}
        className="sticky top-28 hidden w-48 shrink-0 self-start lg:block"
      >
        <ul className="space-y-1">
          {items.map(({ section, content }) => (
            <li key={section}>
              <Link
                href={href(section)}
                scroll={false}
                aria-current={section === current ? "page" : undefined}
                className={cn(
                  "flex min-h-9 items-center border-l-2 px-3 text-sm transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                  section === current
                    ? "border-primary bg-muted/50 font-medium"
                    : "border-transparent text-muted-foreground hover:bg-muted/30 hover:text-foreground",
                )}
              >
                {content}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    </>
  );
}
