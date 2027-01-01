import { memo, type ReactNode } from "react";
import { Button } from "@insightflare/ui/button";
import { PageHeading } from "@insightflare/ui/page-heading";
import { RiArrowLeftLine } from "@remixicon/react";

import type { AppMessages } from "@/lib/i18n/messages";
import { navigateWithTransition } from "@/lib/page-transition";
import { useRouter } from "@/lib/router";

export const EventPageHeader = memo(function EventPageHeader({
  messages,
  title,
  subtitle,
  backHref,
  backLabel,
  onBack,
  extraActions,
}: {
  messages: AppMessages;
  title: string;
  subtitle: string;
  backHref?: string;
  backLabel?: string;
  onBack?: () => void;
  extraActions?: ReactNode;
}) {
  const router = useRouter();
  const handleBack = onBack
    ? onBack
    : backHref
      ? () => navigateWithTransition(router, backHref)
      : null;

  return (
    <PageHeading
      title={title}
      subtitle={subtitle}
      actions={
        <>
          {extraActions}
          {handleBack ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleBack}
            >
              <RiArrowLeftLine data-icon="inline-start" />
              {backLabel || messages.common.backToTeam}
            </Button>
          ) : null}
        </>
      }
    />
  );
});
