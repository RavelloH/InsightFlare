import {
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@insightflare/ui/dropdown-menu";
import { useQuery } from "@tanstack/react-query";

import {
  analysisHref,
  customAnalysisListQueryOptions,
} from "@/lib/custom-dashboards/client/custom-analyses";
import type { AppMessages } from "@/lib/i18n/messages";
import Link, { useSearchParams } from "@/lib/router";

export function CustomAnalysisMenu({
  base,
  viewer,
  siteId,
  canCreate,
  messages,
}: {
  base: string;
  viewer: string;
  siteId: string;
  canCreate: boolean;
  messages: AppMessages;
}) {
  const copy = messages.customAnalyses;
  const search = useSearchParams();
  const list = useQuery(customAnalysisListQueryOptions(viewer, siteId, ""));
  return (
    <>
      <DropdownMenuItem asChild>
        <Link href={analysisHref(base, search)}>{copy.manage}</Link>
      </DropdownMenuItem>
      {canCreate && (
        <DropdownMenuItem asChild>
          <Link href={analysisHref(base + "/new", search)}>{copy.create}</Link>
        </DropdownMenuItem>
      )}
      {list.data?.items.length ? <DropdownMenuSeparator /> : null}
      {list.data?.items.slice(0, 8).map((item) => (
        <DropdownMenuItem key={item.id} asChild>
          <Link
            href={analysisHref(
              base + "/" + encodeURIComponent(item.id),
              search,
            )}
            className="max-w-64 truncate"
          >
            {item.name}
          </Link>
        </DropdownMenuItem>
      ))}
    </>
  );
}
