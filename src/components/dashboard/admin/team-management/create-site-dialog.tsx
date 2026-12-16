import type { ReactNode } from "react";
import {
  ResponsiveDialog as Dialog,
  ResponsiveDialogContent as DialogContent,
  ResponsiveDialogDescription as DialogDescription,
  ResponsiveDialogHeader as DialogHeader,
  ResponsiveDialogTitle as DialogTitle,
} from "@insightflare/ui/responsive-dialog";
import { RiGlobalLine } from "@remixicon/react";

import { ProjectCreateFlow } from "@/components/dashboard/common/project-create-flow";

import {
  type TeamManagementViewModel,
  useTeamManagementContext,
} from "./context";

type CreateSiteDialogProps = Pick<
  TeamManagementViewModel,
  | "createSiteDialogOpen"
  | "createSiteDomain"
  | "createSiteError"
  | "createSiteName"
  | "createSitePublicSlug"
  | "creatingSite"
  | "handleCreateSite"
  | "messages"
  | "setCreateSiteDialogOpen"
  | "setCreateSiteDomain"
  | "setCreateSiteError"
  | "setCreateSiteName"
  | "setCreateSitePublicSlug"
  | "siteCreateCopy"
> & { teamField?: ReactNode; preview?: boolean };

export function TeamManagementCreateSiteDialog() {
  return <CreateSiteDialog {...useTeamManagementContext()} />;
}

export function CreateSiteDialog(props: CreateSiteDialogProps) {
  const {
    createSiteDialogOpen,
    createSiteDomain,
    createSiteError,
    createSiteName,
    createSitePublicSlug,
    creatingSite,
    handleCreateSite,
    messages,
    setCreateSiteDialogOpen,
    setCreateSiteDomain,
    setCreateSiteError,
    setCreateSiteName,
    setCreateSitePublicSlug,
    siteCreateCopy,
  } = props;

  function changeOpen(next: boolean) {
    if (!next && creatingSite) return;
    setCreateSiteDialogOpen(next);
    if (!next) {
      setCreateSiteName("");
      setCreateSiteDomain("");
      setCreateSitePublicSlug("");
      setCreateSiteError("");
    }
  }

  return (
    <Dialog open={createSiteDialogOpen} onOpenChange={changeOpen}>
      <DialogContent desktopClassName="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle icon={RiGlobalLine}>
            {siteCreateCopy.createTitle}
          </DialogTitle>
          <DialogDescription>{siteCreateCopy.createSubtitle}</DialogDescription>
        </DialogHeader>
        {/* Keep the full surface mounted until the dialog/drawer finishes exiting. */}
        <ProjectCreateFlow
          dialog
          copy={siteCreateCopy}
          domain={createSiteDomain}
          error={createSiteError}
          name={createSiteName}
          publicSlug={createSitePublicSlug}
          creating={creatingSite}
          messages={messages}
          onCancel={() => changeOpen(false)}
          onSubmit={() => void handleCreateSite()}
          setDomain={setCreateSiteDomain}
          setName={setCreateSiteName}
          setPublicSlug={setCreateSitePublicSlug}
          teamField={props.teamField}
          preview={props.preview}
        />
      </DialogContent>
    </Dialog>
  );
}
