import { useEffect, useSyncExternalStore } from "react";

import type { AppMessages } from "@/lib/i18n/messages";

/** Kept apart from the settings page, so the shell can list its sections. */
export const SETTINGS_SECTIONS = [
  "basic",
  "collection",
  "plugins",
  "rules",
  "reports",
  "insights",
  "danger",
] as const;
export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number];

export function readSettingsSection(value: string | null): SettingsSectionId {
  return SETTINGS_SECTIONS.find((section) => section === value) ?? "basic";
}

export function settingsSectionTitles(
  copy: AppMessages["siteSettings"],
): Record<SettingsSectionId, string> {
  return {
    basic: copy.sections.basic.title,
    collection: copy.sections.collection.title,
    plugins: copy.plugins.title,
    rules: copy.sections.rules.title,
    reports: copy.sections.reports.title,
    insights: copy.sections.insights.title,
    danger: copy.sections.danger.title,
  };
}

// The tabs live in the shell, the drafts in the page.
let unsaved = "";
const listeners = new Set<() => void>();

function publish(next: string) {
  if (next === unsaved) return;
  unsaved = next;
  listeners.forEach((listener) => listener());
}

export function usePublishUnsavedSections(
  dirty: Partial<Record<SettingsSectionId, boolean>>,
) {
  const sections = SETTINGS_SECTIONS.filter((section) => dirty[section]).join();
  useEffect(() => publish(sections), [sections]);
  useEffect(() => () => publish(""), []);
}

export function useUnsavedSections(): readonly string[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => unsaved,
    () => "",
  ).split(",");
}
