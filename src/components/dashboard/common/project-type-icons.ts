import { RiDeviceLine, RiGlobalLine, RiServerLine } from "@remixicon/react";

import type { AppMessages } from "@/lib/i18n/messages";
import type { ProjectType } from "@/lib/project-type";

export const PROJECT_TYPE_ICONS = {
  web: RiGlobalLine,
  app: RiDeviceLine,
  server: RiServerLine,
} satisfies Record<ProjectType, typeof RiGlobalLine>;

export function projectTypeCopy(messages: AppMessages, type: ProjectType) {
  const { web, app, server } = messages.projects.types;
  return { web, app, server }[type];
}
