import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import { OverlayScrollbar } from "@insightflare/ui/overlay-scrollbar";
import { Spinner } from "@insightflare/ui/spinner";
import {
  RiCodeLine,
  RiFileCopyLine,
  RiSettings3Line,
  RiShareForwardLine,
} from "@remixicon/react";
import { toast } from "sonner";

import { HighlightedCode } from "@/components/code/highlighted-code";
import type { AppMessages } from "@/lib/i18n/messages";

import { SdkGuide } from "./sdk-guide";
import type { SiteInfo } from "./settings-draft";
import { SettingsSection, SettingsSwitch } from "./settings-fields";
import { randomPublicSlug } from "./settings-model";

export function BasicSection({
  info,
  onChange,
  disabled,
  serverOnly,
  invalidDomain,
  origin,
  script,
  loadingScript,
  messages,
}: {
  info: SiteInfo;
  onChange: (patch: Partial<SiteInfo>) => void;
  disabled: boolean;
  serverOnly: boolean;
  invalidDomain: boolean;
  origin: string;
  script: string;
  loadingScript: boolean;
  messages: AppMessages;
}) {
  const copy = messages.siteSettings;
  const publicLink =
    info.publicEnabled && info.publicSlug.trim() && origin
      ? `${origin}/share/${encodeURIComponent(info.publicSlug.trim())}`
      : "";
  const copyText = (text: string, done: string, failed: string) =>
    void navigator.clipboard.writeText(text).then(
      () => toast.success(done),
      () => toast.error(failed),
    );

  return (
    <SettingsSection
      title={copy.sections.basic.title}
      description={copy.sections.basic.description}
    >
      <Card className="h-full">
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiSettings3Line className="size-4" />
            {copy.editTitle}
          </CardTitle>
          <CardDescription>{copy.editSubtitle}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="site-settings-name">{copy.nameLabel}</Label>
            <Input
              id="site-settings-name"
              value={info.name}
              onChange={(event) => onChange({ name: event.target.value })}
              minLength={2}
              disabled={disabled}
              required
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="site-settings-project-slug">
              {copy.projectSlugLabel}
            </Label>
            <Input
              id="site-settings-project-slug"
              value={info.projectSlug}
              onChange={(event) =>
                onChange({ projectSlug: event.target.value })
              }
              maxLength={255}
              required
              disabled={disabled}
            />
            <p className="text-xs text-muted-foreground">
              {copy.projectSlugHint}
            </p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="site-settings-domain">{copy.domainLabel}</Label>
            <Input
              id="site-settings-domain"
              value={info.domain}
              required={!serverOnly || info.domain.length > 0}
              aria-invalid={invalidDomain || undefined}
              aria-describedby={
                invalidDomain
                  ? "project-settings-domain-error"
                  : serverOnly
                    ? "project-settings-domain-hint"
                    : undefined
              }
              onChange={(event) => onChange({ domain: event.target.value })}
              disabled={disabled}
            />
            {invalidDomain ? (
              <p
                id="project-settings-domain-error"
                role="alert"
                className="text-xs text-destructive"
              >
                {messages.projects.invalidDomain}
              </p>
            ) : serverOnly ? (
              <p
                id="project-settings-domain-hint"
                className="text-xs text-muted-foreground"
              >
                {messages.projects.missingDomainHint}
              </p>
            ) : null}
          </div>
        </CardContent>
      </Card>

      <Card className="h-full">
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiShareForwardLine className="size-4" />
            {copy.publicSharingTitle}
          </CardTitle>
          <CardDescription>{copy.publicSharingSubtitle}</CardDescription>
        </CardHeader>
        <CardContent>
          <SettingsSwitch
            id="site-settings-public-enabled"
            label={copy.publicEnabledLabel}
            checked={info.publicEnabled}
            disabled={disabled}
            onCheckedChange={(publicEnabled) =>
              onChange({
                publicEnabled,
                ...(publicEnabled && !info.publicSlug.trim()
                  ? { publicSlug: randomPublicSlug() }
                  : {}),
              })
            }
          />
          <AutoResizer initial={false} duration={0.24}>
            <AutoTransition
              initial={false}
              duration={0.18}
              type="fade"
              transitionKey={info.publicEnabled ? "enabled" : "disabled"}
            >
              {info.publicEnabled && (
                <div className="space-y-4 px-px pb-px pt-5">
                  <div className="space-y-2">
                    <Label htmlFor="site-settings-public-slug">
                      {copy.publicSlugLabel}
                    </Label>
                    <Input
                      id="site-settings-public-slug"
                      value={info.publicSlug}
                      placeholder={copy.publicSlugPlaceholder}
                      onChange={(event) =>
                        onChange({ publicSlug: event.target.value })
                      }
                      disabled={disabled}
                    />
                    <p className="text-xs text-muted-foreground">
                      {copy.publicSlugHint}
                    </p>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="site-settings-public-link">
                      {copy.publicLinkLabel}
                    </Label>
                    <div className="flex gap-2">
                      <Input
                        id="site-settings-public-link"
                        value={publicLink}
                        readOnly
                      />
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() =>
                          copyText(
                            publicLink,
                            copy.copiedLink,
                            copy.toasts.saveFailed,
                          )
                        }
                        disabled={!publicLink}
                      >
                        <RiFileCopyLine data-icon="inline-start" />
                        <span>
                          {messages.teamManagement.publicLinks.copyLink}
                        </span>
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </AutoTransition>
          </AutoResizer>
        </CardContent>
      </Card>

      <Card className="lg:col-span-2">
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiCodeLine className="size-4" />
            {copy.scriptTitle}
          </CardTitle>
          <CardDescription>{copy.scriptSubtitle}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <p className="text-xs text-muted-foreground">{copy.scriptHint}</p>
          <AutoResizer initial={false}>
            <AutoTransition
              initial={false}
              transitionKey={loadingScript ? "loading" : "snippet"}
              duration={0.2}
            >
              <div className="min-h-10 border bg-muted/30 p-3">
                {loadingScript ? (
                  <div className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                    <Spinner className="size-4" />
                    {copy.loadingScript}
                  </div>
                ) : (
                  <OverlayScrollbar
                    axis="horizontal"
                    className="text-xs leading-relaxed text-foreground"
                    contentClassName="w-max min-w-full"
                  >
                    {script ? (
                      <HighlightedCode
                        source={script}
                        language="html"
                        className="font-mono whitespace-pre"
                      />
                    ) : (
                      <code className="font-mono whitespace-pre">
                        {copy.scriptUnavailable}
                      </code>
                    )}
                  </OverlayScrollbar>
                )}
              </div>
            </AutoTransition>
          </AutoResizer>
          <Button
            type="button"
            variant="outline"
            className="self-start"
            onClick={() =>
              copyText(script, copy.copiedScript, copy.toasts.scriptLoadFailed)
            }
            disabled={loadingScript || !script}
          >
            <RiFileCopyLine data-icon="inline-start" />
            <span>{copy.copyScript}</span>
          </Button>
        </CardContent>
      </Card>

      {!serverOnly && (
        <SdkGuide
          copy={copy}
          script={script}
          onCopy={(code) =>
            copyText(code, copy.sdkGuide.copied, copy.sdkGuide.copyFailed)
          }
        />
      )}
    </SettingsSection>
  );
}
