import { useMemo, useState } from "react";

import type { CanvasCardSelection } from "@/lib/custom-dashboards/client/api";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";

import { AddCardDialog, type AddCardItem } from "./add-card-dialog";
import { canvasDefaultTitle } from "./canvas-card-heading";
import { CardPresetGallery } from "./card-preset-gallery";
import { type CatalogTeam, useSourceCatalog } from "./source-catalog";

const SELECTION: CanvasCardSelection = {};

/**
 * From an analysis page to a dashboard: choose what to see of this site, then
 * where to keep it. The pages draw with components of their own, so what is
 * offered is every preset, which is what a card can really show.
 */
export function AddToDashboard({
  open,
  onOpenChange,
  siteId,
  team,
  userId,
  dashboardHref,
  locale,
  messages,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly siteId: string;
  readonly team: CatalogTeam;
  readonly userId: string;
  readonly dashboardHref: (id: string, teamId: string | null) => string;
  readonly locale: Locale;
  readonly messages: AppMessages;
}) {
  const teams = useMemo(
    () => [{ id: team.id, name: team.name }],
    [team.id, team.name],
  );
  const catalog = useSourceCatalog(userId, teams);
  const [item, setItem] = useState<AddCardItem | null>(null);
  const [adding, setAdding] = useState(false);
  return (
    <>
      <CardPresetGallery
        open={open}
        onOpenChange={onOpenChange}
        catalog={catalog}
        selection={SELECTION}
        site={siteId}
        replaces={false}
        locale={locale}
        messages={messages}
        onUse={(card, size) => {
          setItem({ card, size, name: canvasDefaultTitle(card, messages, []) });
          setAdding(true);
        }}
      />
      <AddCardDialog
        item={item}
        open={adding}
        onOpenChange={setAdding}
        userId={userId}
        catalog={catalog}
        dashboardHref={dashboardHref}
        messages={messages}
      />
    </>
  );
}
