import { useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@insightflare/ui/alert-dialog";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { Label } from "@insightflare/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Spinner } from "@insightflare/ui/spinner";
import {
  RiArrowRightLine,
  RiCloseLine,
  RiDeleteBinLine,
} from "@remixicon/react";

import type { AppMessages } from "@/lib/i18n/messages";

import { SettingsSection } from "./settings-fields";
import type { SiteSettingsClientPageProps } from "./settings-model";

function ActionLabel({
  busy,
  busyLabel,
  label,
  icon: Icon,
}: {
  busy: boolean;
  busyLabel: string;
  label: string;
  icon: typeof RiDeleteBinLine;
}) {
  return (
    <AutoTransition
      initial={false}
      transitionKey={busy ? "busy" : "idle"}
      className="inline-flex items-center gap-[var(--button-content-gap)]"
    >
      {busy ? (
        <Spinner data-icon="inline-start" />
      ) : (
        <Icon data-icon="inline-start" />
      )}
      {busy ? busyLabel : label}
    </AutoTransition>
  );
}

export function DangerSection({
  teams,
  activeTeamId,
  disabled,
  transferring,
  deleting,
  onTransfer,
  onDelete,
  messages,
}: {
  teams: SiteSettingsClientPageProps["teams"];
  activeTeamId: string;
  disabled: boolean;
  transferring: boolean;
  deleting: boolean;
  onTransfer: (teamId: string) => void;
  onDelete: () => void;
  messages: AppMessages;
}) {
  const copy = messages.siteSettings;
  const [teamId, setTeamId] = useState(activeTeamId);
  const [confirming, setConfirming] = useState(false);
  return (
    <SettingsSection
      id="site-settings-danger"
      title={copy.sections.danger.title}
      description={copy.sections.danger.description}
      danger
    >
      <Card className="h-full">
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiArrowRightLine className="size-4" />
            {copy.transferTitle}
          </CardTitle>
          <CardDescription>{copy.transferSubtitle}</CardDescription>
        </CardHeader>
        <CardContent className="flex h-full flex-col gap-4">
          <div className="space-y-2">
            <Label htmlFor="site-settings-transfer-team">
              {copy.transferTeamLabel}
            </Label>
            <Select
              value={teamId}
              onValueChange={setTeamId}
              disabled={disabled}
            >
              <SelectTrigger
                id="site-settings-transfer-team"
                className="w-full"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {teams.map((team) => (
                  <SelectItem key={team.id} value={team.id}>
                    {team.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button
            type="button"
            className="mt-auto self-start"
            disabled={disabled || teamId === activeTeamId}
            onClick={() => onTransfer(teamId)}
          >
            <ActionLabel
              busy={transferring}
              busyLabel={copy.transferring}
              label={copy.transfer}
              icon={RiArrowRightLine}
            />
          </Button>
        </CardContent>
      </Card>

      <AlertDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!deleting) setConfirming(open);
        }}
      >
        <Card className="h-full border-destructive/40">
          <CardHeader>
            <CardTitle className="inline-flex items-center gap-2">
              <RiDeleteBinLine className="size-4" />
              {copy.deleteTitle}
            </CardTitle>
            <CardDescription>{copy.deleteSubtitle}</CardDescription>
          </CardHeader>
          <CardContent className="flex h-full items-end">
            <AlertDialogTrigger asChild>
              <Button type="button" variant="destructive" disabled={disabled}>
                <ActionLabel
                  busy={deleting}
                  busyLabel={copy.deleting}
                  label={copy.delete}
                  icon={RiDeleteBinLine}
                />
              </Button>
            </AlertDialogTrigger>
          </CardContent>
        </Card>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle icon={RiDeleteBinLine}>
              {copy.deleteTitle}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {copy.deleteConfirm}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={disabled}>
              <RiCloseLine className="size-4" />
              <span>{messages.teamSelect.cancel}</span>
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={disabled}
              onClick={(event) => {
                event.preventDefault();
                onDelete();
              }}
            >
              <ActionLabel
                busy={deleting}
                busyLabel={copy.deleting}
                label={copy.delete}
                icon={RiDeleteBinLine}
              />
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  );
}
