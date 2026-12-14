import { Button } from "@insightflare/ui/button";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
  ResponsiveDialogTrigger,
} from "@insightflare/ui/responsive-dialog";
import { RiBookOpenLine, RiExternalLinkLine } from "@remixicon/react";

interface SystemSettingsGuideDialogProps {
  triggerLabel: string;
  title: string;
  description: string;
  steps: string[];
  triggerClassName?: string;
  links?: Readonly<Record<number, { label: string; href: string }>>;
}

export function SystemSettingsGuideDialog({
  triggerLabel,
  title,
  description,
  steps,
  links,
  triggerClassName,
}: SystemSettingsGuideDialogProps) {
  return (
    <ResponsiveDialog>
      <ResponsiveDialogTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="default"
          className={triggerClassName}
        >
          <RiBookOpenLine data-icon="inline-start" />
          {triggerLabel}
        </Button>
      </ResponsiveDialogTrigger>
      <ResponsiveDialogContent desktopClassName="max-w-lg">
        <ResponsiveDialogHeader className="pr-8">
          <ResponsiveDialogTitle icon={RiBookOpenLine}>
            {title}
          </ResponsiveDialogTitle>
          <ResponsiveDialogDescription>
            {description}
          </ResponsiveDialogDescription>
        </ResponsiveDialogHeader>
        <ResponsiveDialogBody>
          <ol className="grid gap-4 text-sm text-muted-foreground">
            {steps.map((step, index) => (
              <li key={step} className="flex items-start gap-3">
                <span
                  className="flex size-7 shrink-0 items-center justify-center bg-muted text-foreground font-medium"
                  aria-hidden
                >
                  {index + 1}
                </span>
                <div className="min-w-0 space-y-2">
                  <p>{step}</p>
                  {links?.[index] && (
                    <Button asChild variant="outline" size="sm">
                      <a
                        href={links[index].href}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {links[index].label}
                        <RiExternalLinkLine data-icon="inline-end" />
                      </a>
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ol>
        </ResponsiveDialogBody>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  );
}
