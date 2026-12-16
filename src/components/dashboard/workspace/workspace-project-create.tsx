import { useState } from "react";
import { Button } from "@insightflare/ui/button";
import { Label } from "@insightflare/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { RiAddLine } from "@remixicon/react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { CreateSiteDialog } from "@/components/dashboard/admin/team-management/create-site-dialog";
import {
  getSiteSlug,
  postJson,
} from "@/components/dashboard/admin/team-management/model";
import { buildSitePath } from "@/lib/dashboard/paths";
import { canManageTeam } from "@/lib/dashboard/permissions";
import type { DashboardRootContext } from "@/lib/dashboard/server";
import type { SiteData } from "@/lib/dashboard-api/contract/types";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { navigateWithTransition } from "@/lib/page-transition";
import { useRouter } from "@/lib/router";

export function WorkspaceProjectCreate({
  locale,
  messages,
  dashboard,
  preview,
}: {
  locale: Locale;
  messages: AppMessages;
  dashboard: DashboardRootContext;
  preview: boolean;
}) {
  const siteCreateCopy = messages.adminSites;
  const teams = dashboard.teams.filter((team) =>
    canManageTeam(team.membershipRole, dashboard.user.systemRole),
  );
  const [teamId, setTeamId] = useState(teams[0]?.id ?? "");
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [domain, setDomain] = useState("");
  const [slug, setSlug] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const router = useRouter();
  const queryClient = useQueryClient();
  const team = teams.find((item) => item.id === teamId) ?? teams[0];

  async function handleCreateSite() {
    if (preview || saving || !team) return;
    if (name.trim().length < 2) {
      setError(siteCreateCopy.invalidInput);
      return;
    }
    setSaving(true);
    setError("");
    try {
      const created = await postJson<SiteData>("sites", {
        teamId: team.id,
        projectType: "web",
        name: name.trim(),
        domain: domain.trim(),
        publicSlug: slug.trim() || undefined,
      });
      setOpen(false);
      setName("");
      setDomain("");
      setSlug("");
      if (import.meta.env.VITE_DEMO_MODE === "1") {
        toast.success(messages.projects.demoCreated);
        return;
      }
      toast.success(siteCreateCopy.createSuccess);
      void queryClient.invalidateQueries({
        queryKey: ["workspace", "inventory"],
      });
      navigateWithTransition(
        router,
        buildSitePath(locale, team.slug, getSiteSlug(created), "settings"),
      );
      router.refresh();
    } catch (cause) {
      const message =
        cause instanceof Error ? cause.message : siteCreateCopy.createFailed;
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }

  if (!team) return null;

  return (
    <>
      <Button onClick={() => setOpen(true)}>
        <RiAddLine data-icon="inline-start" />
        {siteCreateCopy.create}
      </Button>
      <CreateSiteDialog
        createSiteDialogOpen={open}
        createSiteDomain={domain}
        createSiteError={error}
        createSiteName={name}
        createSitePublicSlug={slug}
        creatingSite={saving}
        handleCreateSite={handleCreateSite}
        messages={messages}
        setCreateSiteDialogOpen={setOpen}
        setCreateSiteDomain={setDomain}
        setCreateSiteError={setError}
        setCreateSiteName={setName}
        setCreateSitePublicSlug={setSlug}
        siteCreateCopy={siteCreateCopy}
        preview={preview}
        teamField={
          teams.length > 1 ? (
            <div className="space-y-1.5">
              <Label htmlFor="onboarding-team">{siteCreateCopy.team}</Label>
              <Select
                value={team?.id}
                onValueChange={setTeamId}
                disabled={saving}
              >
                <SelectTrigger id="onboarding-team" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {teams.map((item) => (
                    <SelectItem key={item.id} value={item.id}>
                      {item.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : undefined
        }
      />
    </>
  );
}
