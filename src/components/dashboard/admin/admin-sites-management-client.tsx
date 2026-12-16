import { useEffect, useState } from "react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { DataTableSwitch } from "@insightflare/ui/data-table-switch";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import { PageHeading } from "@insightflare/ui/page-heading";
import { TableCell, TableHead, TableRow } from "@insightflare/ui/table";
import { TableActionButton } from "@insightflare/ui/table-action-button";
import { RiAddLine, RiFileList3Line, RiLineChartLine } from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";

import { ProjectCreateFlow } from "@/components/dashboard/common/project-create-flow";
import { useDashboardTimeZone } from "@/components/dashboard/shell/dashboard-query-provider";
import { useHydrated } from "@/hooks/use-hydrated";
import { shortDateTime } from "@/lib/dashboard/format";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type { SiteData, TeamData } from "@/lib/dashboard-api/client/edge";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { navigateWithTransition } from "@/lib/page-transition";
import { getProjectSlug } from "@/lib/project-slug";
import { useRouter } from "@/lib/router";
interface AdminSitesManagementClientProps {
  locale: Locale;
  messages: AppMessages;
  activeTeam: TeamData;
  initialSites?: readonly SiteData[] | null;
}
function siteSlug(site: SiteData): string {
  return getProjectSlug(site);
}
async function fetchSites(
  teamId: string,
  signal?: AbortSignal,
): Promise<SiteData[]> {
  return requestAdminService<SiteData[]>("sites", {
    params: { teamId },
    signal,
  });
}
export function AdminSitesManagementClient({
  locale,
  messages,
  activeTeam,
  initialSites = null,
}: AdminSitesManagementClientProps) {
  const hydrated = useHydrated();
  const timeZone = useDashboardTimeZone();
  const router = useRouter();
  const t = messages.adminSites;
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState("");
  const [name, setName] = useState("");
  const [domain, setDomain] = useState("");
  const [publicSlug, setPublicSlug] = useState("");
  const sitesQuery = useQuery({
    queryKey: ["dashboard", "admin-sites", activeTeam.id],
    queryFn: ({ signal }) => fetchSites(activeTeam.id, signal),
    initialData: initialSites ?? undefined,
    enabled: typeof window !== "undefined" && Boolean(activeTeam.id),
  });
  const sites = sitesQuery.data ?? [];
  const loading = sitesQuery.isPending;

  useEffect(() => {
    if (!sitesQuery.isError) return;
    const message =
      sitesQuery.error instanceof Error
        ? sitesQuery.error.message
        : t.loadFailed;
    toast.error(message || t.loadFailed);
  }, [
    sitesQuery.error,
    sitesQuery.errorUpdatedAt,
    sitesQuery.isError,
    t.loadFailed,
  ]);

  async function handleCreateSite() {
    const team = activeTeam;
    if (!team?.id) return;
    if (name.trim().length < 2) {
      setFormError(t.invalidInput);
      return;
    }

    setFormError("");
    setSubmitting(true);
    try {
      const data = await requestAdminService<SiteData>("sites", {
        method: "POST",
        body: {
          teamId: team.id,
          projectType: "web",
          name: name.trim(),
          domain: domain.trim(),
          publicSlug: publicSlug.trim() || undefined,
        },
      });
      setName("");
      setDomain("");
      setPublicSlug("");
      if (import.meta.env.VITE_DEMO_MODE === "1") {
        toast.success(messages.projects.demoCreated);
        return;
      }
      toast.success(t.createSuccess);
      navigateWithTransition(
        router,
        `/${locale}/app/${team.slug}/${siteSlug(data)}/settings`,
      );
      router.refresh();
    } catch (error) {
      const message = error instanceof Error ? error.message : t.createFailed;
      setFormError(message || t.createFailed);
    } finally {
      setSubmitting(false);
    }
  }

  const noDataText = t.noData;

  return (
    <div className="space-y-4">
      <PageHeading title={t.title} subtitle={t.subtitle} />

      <Card className="max-w-5xl">
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiAddLine className="size-4" />
            {t.createTitle}
          </CardTitle>
          <CardDescription>{t.createSubtitle}</CardDescription>
        </CardHeader>
        <CardContent>
          <ProjectCreateFlow
            copy={t}
            domain={domain}
            error={formError}
            name={name}
            publicSlug={publicSlug}
            creating={submitting}
            messages={messages}
            onSubmit={() => void handleCreateSite()}
            setDomain={setDomain}
            setName={setName}
            setPublicSlug={setPublicSlug}
            disabled={!hydrated}
            teamField={
              <div className="mt-3 space-y-1.5">
                <Label htmlFor="admin-site-team">{t.team}</Label>
                <Input id="admin-site-team" value={activeTeam.name} readOnly />
              </div>
            }
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiFileList3Line className="size-4" />
            {t.listTitle}
          </CardTitle>
          <CardDescription>{t.listSubtitle}</CardDescription>
        </CardHeader>
        <CardContent>
          <DataTableSwitch
            loading={loading}
            hasContent={sites.length > 0}
            loadingLabel={messages.common.loading}
            emptyLabel={noDataText}
            colSpan={5}
            header={
              <TableRow>
                <TableHead>{t.columns.name}</TableHead>
                <TableHead>{t.columns.domain}</TableHead>
                <TableHead>{t.columns.slug}</TableHead>
                <TableHead>{t.columns.created}</TableHead>
                <TableHead className="text-right">{t.columns.action}</TableHead>
              </TableRow>
            }
            rows={sites.map((site) => (
              <TableRow key={site.id}>
                <TableCell className="font-medium">{site.name}</TableCell>
                <TableCell className="font-mono">
                  {site.domain || t.serverOnly}
                </TableCell>
                <TableCell className="font-mono">{siteSlug(site)}</TableCell>
                <TableCell>
                  {shortDateTime(locale, site.createdAt, timeZone)}
                </TableCell>
                <TableCell className="text-right">
                  {activeTeam ? (
                    <TableActionButton
                      onClick={() => {
                        navigateWithTransition(
                          router,
                          `/${locale}/app/${activeTeam.slug}/${siteSlug(site)}`,
                        );
                      }}
                      label={t.open}
                    >
                      <RiLineChartLine className="size-4" />
                    </TableActionButton>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
          />
        </CardContent>
      </Card>
    </div>
  );
}
