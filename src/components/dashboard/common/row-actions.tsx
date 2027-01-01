import type { TabbedDataTableRowAction } from "@insightflare/ui/tabbed-table";
import {
  RiArrowRightUpLine,
  RiFilterLine,
  RiFilterOffLine,
} from "@remixicon/react";

import type { AppMessages } from "@/lib/i18n/messages";

export function filterRowAction(
  messages: AppMessages,
  active: boolean,
  onSelect: () => void,
): TabbedDataTableRowAction {
  const Icon = active ? RiFilterOffLine : RiFilterLine;
  return {
    key: "filter",
    label: active
      ? messages.common.rowActions.clearFilter
      : messages.common.rowActions.filter,
    icon: <Icon />,
    onSelect,
  };
}

export function openRowAction(
  messages: AppMessages,
  url: string,
): TabbedDataTableRowAction {
  return {
    key: "open",
    label: messages.common.open,
    icon: <RiArrowRightUpLine />,
    onSelect: () => {
      globalThis.window.open(url, "_blank", "noopener,noreferrer");
    },
  };
}
