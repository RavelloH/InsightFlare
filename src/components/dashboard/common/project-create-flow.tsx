import { type ReactNode, useCallback, useId, useRef, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import { Label } from "@insightflare/ui/label";
import {
  ResponsiveDialogBody,
  ResponsiveDialogFooter,
} from "@insightflare/ui/responsive-dialog";
import { Spinner } from "@insightflare/ui/spinner";
import {
  RiAddLine,
  RiArrowLeftLine,
  RiArrowRightLine,
  RiCloseLine,
} from "@remixicon/react";

import type { AppMessages } from "@/lib/i18n/messages";
import { normalizeWebDomain } from "@/lib/project-type";

import { ProjectTypeSelector } from "./project-type-selector";

export interface ProjectCreateFlowProps {
  copy: AppMessages["adminSites"];
  domain: string;
  error: string;
  name: string;
  publicSlug: string;
  creating: boolean;
  messages: AppMessages;
  onCancel?: () => void;
  onSubmit: () => void;
  setDomain: (value: string) => void;
  setName: (value: string) => void;
  setPublicSlug: (value: string) => void;
  teamField?: ReactNode;
  preview?: boolean;
  disabled?: boolean;
  dialog?: boolean;
}

export function ProjectCreateFlow({
  copy,
  domain,
  error,
  name,
  publicSlug,
  creating,
  messages,
  onCancel,
  onSubmit,
  setDomain,
  setName,
  setPublicSlug,
  teamField,
  preview,
  disabled,
  dialog,
}: ProjectCreateFlowProps) {
  const id = useId();
  const returningToType = useRef(false);
  const focusDetails = useCallback((node: HTMLInputElement | null) => {
    node?.focus({ preventScroll: true });
  }, []);
  const focusType = useCallback((node: HTMLDivElement | null) => {
    if (!node || !returningToType.current) return;
    returningToType.current = false;
    node
      .querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')
      ?.focus({ preventScroll: true });
  }, []);
  const [details, setDetails] = useState(false);
  const [invalidDomain, setInvalidDomain] = useState(false);
  const text = messages.projects;
  const Body = dialog ? ResponsiveDialogBody : "div";
  const Footer = dialog ? ResponsiveDialogFooter : "div";

  function showDetails(next: boolean) {
    returningToType.current = !next;
    setDetails(next);
    // AutoTransition can still be showing the previous step. React's ref
    // callback focuses the next control when the newly mounted step is ready.
  }

  return (
    <div
      className={dialog ? "flex min-h-0 flex-1 flex-col gap-3" : "space-y-4"}
    >
      <Body>
        <AutoResizer initial={false}>
          <AutoTransition
            initial={false}
            transitionKey={details ? "details" : "type"}
            type="fade"
            presenceMode="wait"
          >
            {details ? (
              <form
                id={id + "-form"}
                className="grid min-w-0 gap-3 sm:grid-cols-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (creating || disabled || preview) return;
                  if (!normalizeWebDomain(domain)) {
                    setInvalidDomain(true);
                    event.currentTarget
                      .querySelector<HTMLInputElement>("[name=domain]")
                      ?.focus();
                    return;
                  }
                  onSubmit();
                }}
              >
                <div className="min-w-0 sm:col-span-2">
                  <p className="text-sm font-medium">{text.webDetails}</p>
                  {teamField}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={id + "-name"}>{copy.name}</Label>
                  <Input
                    id={id + "-name"}
                    ref={focusDetails}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    minLength={2}
                    required
                    disabled={creating || disabled}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={id + "-domain"}>{copy.domain}</Label>
                  <Input
                    id={id + "-domain"}
                    name="domain"
                    value={domain}
                    onChange={(event) => {
                      setInvalidDomain(false);
                      setDomain(event.target.value);
                    }}
                    required
                    onInvalid={() => setInvalidDomain(true)}
                    aria-invalid={invalidDomain || undefined}
                    aria-describedby={
                      invalidDomain ? id + "-domain-error" : undefined
                    }
                    disabled={creating || disabled}
                  />
                  {invalidDomain ? (
                    <p
                      id={id + "-domain-error"}
                      role="alert"
                      className="text-xs text-destructive"
                    >
                      {text.invalidDomain}
                    </p>
                  ) : null}
                </div>
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor={id + "-public-slug"}>{copy.publicSlug}</Label>
                  <Input
                    id={id + "-public-slug"}
                    value={publicSlug}
                    onChange={(event) => setPublicSlug(event.target.value)}
                    disabled={creating || disabled}
                  />
                </div>
                {error ? (
                  <p
                    role="alert"
                    className="text-xs text-destructive sm:col-span-2"
                  >
                    {error}
                  </p>
                ) : null}
              </form>
            ) : (
              <div ref={focusType}>
                <ProjectTypeSelector messages={messages} />
              </div>
            )}
          </AutoTransition>
        </AutoResizer>
      </Body>
      <Footer className="flex-row flex-wrap justify-end gap-2">
        {onCancel ? (
          <Button
            type="button"
            variant="ghost"
            onClick={onCancel}
            disabled={creating}
          >
            <RiCloseLine data-icon="inline-start" />
            {messages.teamSelect.cancel}
          </Button>
        ) : null}
        {details ? (
          <>
            <Button
              type="button"
              variant="outline"
              onClick={() => showDetails(false)}
              disabled={creating}
            >
              <RiArrowLeftLine data-icon="inline-start" />
              {text.back}
            </Button>
            <Button
              type="submit"
              form={id + "-form"}
              disabled={creating || preview || disabled}
            >
              {creating ? (
                <Spinner data-icon="inline-start" />
              ) : (
                <RiAddLine data-icon="inline-start" />
              )}
              {creating ? copy.creating : copy.create}
            </Button>
          </>
        ) : (
          <Button
            type="button"
            onClick={() => showDetails(true)}
            disabled={disabled}
          >
            {text.next}
            <RiArrowRightLine data-icon="inline-end" />
          </Button>
        )}
      </Footer>
    </div>
  );
}
