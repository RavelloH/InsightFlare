import type { ReactNode } from "react";
import { Button } from "@insightflare/ui/button";
import { Card, CardContent } from "@insightflare/ui/card";
import { PageHeading } from "@insightflare/ui/page-heading";
import { RiAddLine } from "@remixicon/react";

interface ResourceEmptyStateProps {
  title: string;
  description?: string;
  icon: ReactNode;
  actionLabel?: string;
  onCreate?: () => void;
  previewLabel?: string;
  embedded?: boolean;
}

export function ResourceEmptyState({
  title,
  description,
  icon,
  actionLabel,
  onCreate,
  previewLabel,
  embedded = false,
}: ResourceEmptyStateProps) {
  const content = (
    <div className="flex min-h-44 flex-col items-center justify-center gap-3 px-4 py-8 text-center">
      <div className="flex size-12 items-center justify-center bg-muted/40 text-muted-foreground">
        {icon}
      </div>
      <div className="max-w-md space-y-1">
        <h2 className="text-sm font-medium">{title}</h2>
        {description && (
          <p className="text-xs/relaxed text-muted-foreground">{description}</p>
        )}
      </div>
      {actionLabel && (onCreate || previewLabel) && (
        <Button onClick={onCreate} disabled={Boolean(previewLabel)}>
          <RiAddLine data-icon="inline-start" />
          {actionLabel}
        </Button>
      )}
      {previewLabel && (
        <p role="status" className="text-xs text-muted-foreground">
          {previewLabel}
        </p>
      )}
    </div>
  );
  return embedded ? (
    content
  ) : (
    <Card>
      <CardContent>{content}</CardContent>
    </Card>
  );
}

export function ResourceEmptyPreview({
  pageTitle,
  pageDescription,
  ...props
}: ResourceEmptyStateProps & { pageTitle: string; pageDescription: string }) {
  return (
    <div className="space-y-4">
      <PageHeading title={pageTitle} subtitle={pageDescription} />
      <ResourceEmptyState {...props} />
    </div>
  );
}
