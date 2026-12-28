import { useMemo, useRef, useState } from "react";
import { Button } from "@insightflare/ui/button";
import { useQuery } from "@tanstack/react-query";

import {
  analysisHref,
  officialAnalysisStatusQueryOptions,
} from "@/lib/custom-dashboards/client/custom-analyses";
import {
  instantiateLocalizedOfficialAnalysis,
  type OfficialAnalysis,
  officialAnalysisText,
} from "@/lib/custom-dashboards/presets/official-analyses";
import Link, { useSearchParams } from "@/lib/router";

import { projectCanvasReadHost } from "./canvas-read-host";
import {
  type CustomAnalysisPageProps,
  useProjectCanvasCatalog,
} from "./custom-analysis-pages";
import { DashboardBody } from "./dashboard-page";
import { useShownPeriod } from "./use-saved-defaults";

export function OfficialAnalysisPage({
  definition,
  site,
  team,
  viewer,
  canCreate,
  base,
  locale,
  messages,
}: CustomAnalysisPageProps & { definition: OfficialAnalysis }) {
  const copy = messages.customAnalyses;
  const search = useSearchParams();
  const catalog = useProjectCanvasCatalog(site);
  const copyCatalog = useProjectCanvasCatalog(site, team);
  const defaults = useRef<string | null>(null);
  const [openedPeriod] = useState(useShownPeriod());
  const { id, version } = definition;
  const tile = officialAnalysisText(messages, id);
  const config = useMemo(
    () =>
      instantiateLocalizedOfficialAnalysis({ id, siteId: site.id }, messages),
    [id, site.id, messages],
  );
  const host = useMemo(
    () =>
      projectCanvasReadHost(viewer, site.id, id, version + ":" + locale, {
        config,
        locale,
      }),
    [config, id, locale, site.id, version, viewer],
  );
  const status = useQuery(
    officialAnalysisStatusQueryOptions(viewer, site.id, id),
  );
  const data = status.data;
  const copyHref = analysisHref(base + "/analysis/new", search);
  const banner =
    status.isError || data?.history === "unavailable"
      ? copy.historyUnavailable
      : data?.history === "unknown"
        ? copy.historyUnknown
        : data?.history === "absent"
          ? data.collection === "off"
            ? copy.disabledNoHistory
            : data.collection === "on"
              ? copy.enabledNoHistory
              : copy.noHistory
          : data?.history === "present" &&
              (data.collection === "off" || data.collection === "partial")
            ? copy.historicalData
            : null;
  return (
    <DashboardBody
      key={site.id + ":" + id}
      dashboard={{
        id,
        name: tile.title,
        description: tile.description,
        config,
        revision: String(version),
        canEdit: false,
        canDelete: false,
        teamId: null,
        visibility: "private",
        project: {
          siteId: site.id,
          host,
          catalog: copyCatalog,
          fixed: {
            copyHref: canCreate
              ? copyHref +
                (copyHref.includes("?") ? "&" : "?") +
                "official=" +
                encodeURIComponent(id)
              : undefined,
            notices: banner && (
              <div className="flex flex-wrap items-center justify-between gap-3 border bg-muted/30 px-4 py-3 text-sm">
                <p>{banner}</p>
                {canCreate && data?.collection !== "on" && (
                  <Button asChild variant="outline" size="sm">
                    <Link
                      href={
                        base.slice(0, -"/events".length) +
                        "/settings?section=plugins"
                      }
                    >
                      {copy.collectionSettings}
                    </Link>
                  </Button>
                )}
              </div>
            ),
          },
        },
      }}
      userId={viewer}
      catalog={catalog}
      locale={locale}
      messages={messages}
      links={{
        home: base,
        dashboard: (nextId) => base + "/analysis/" + encodeURIComponent(nextId),
        copyDestination: (dashboardId, teamId) =>
          "/" +
          locale +
          "/app" +
          (teamId ? "/" + base.split("/")[3] : "") +
          "/dashboards/" +
          encodeURIComponent(dashboardId),
      }}
      opening={null}
      openedPeriod={openedPeriod}
      appliedDefaults={defaults}
    />
  );
}
