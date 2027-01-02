import { type FormEvent, useEffect, useId, useState } from "react";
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
import { useQuery } from "@tanstack/react-query";

import type { AppMessages } from "@/lib/i18n/messages";
import { normalizeSiteDomain } from "@/lib/site-settings";

import { SettingsSwitch } from "./settings-fields";
import { postJson } from "./settings-model";

interface HostStatus {
  hostname: string;
  zoneId: string;
  backfillPending: number;
  primaryFromHour: number | null;
  observedAt: number | null;
  error: string | null;
}

// Owned by the site-settings page (keyed on user and site). The secret
// survives section changes in memory, never storage, URL or query cache.
export function useAiCloudflareDraft() {
  const [zone, setZone] = useState<string | null>(null);
  const [hosts, setHosts] = useState<string | null>(null);
  const [primary, setPrimary] = useState<boolean | null>(null);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  return {
    zone,
    setZone,
    hosts,
    setHosts,
    primary,
    setPrimary,
    token,
    setToken,
    busy,
    setBusy,
    error,
    setError,
  };
}

export function AiCloudflareSettings({
  draft,
  siteId,
  userId,
  domain,
  locale,
  copy,
}: {
  draft: ReturnType<typeof useAiCloudflareDraft>;
  siteId: string;
  userId: string;
  domain: string;
  locale: string;
  copy: AppMessages["siteSettings"]["aiCloudflare"];
}) {
  const id = useId();
  const {
    zone,
    setZone,
    hosts,
    setHosts,
    primary,
    setPrimary,
    token,
    setToken,
    busy,
    setBusy,
    error,
    setError,
  } = draft;
  const status = useQuery({
    queryKey: ["site-ai-cloudflare", userId, siteId],
    queryFn: () =>
      postJson<HostStatus[]>(
        "sites",
        { siteId, intent: "ai_cf_status" },
        "PATCH",
      ),
    enabled: typeof window !== "undefined",
  });
  useEffect(() => {
    if (status.data && zone === null) setZone(status.data[0]?.zoneId ?? "");
    if (status.data && hosts === null)
      setHosts(
        status.data.length
          ? status.data.map((row) => row.hostname).join(", ")
          : normalizeSiteDomain(domain),
      );
    if (status.data && primary === null)
      setPrimary(status.data.some((row) => row.primaryFromHour !== null));
  }, [
    domain,
    hosts,
    primary,
    status.data,
    zone,
    setZone,
    setHosts,
    setPrimary,
  ]);

  async function mutate(intent: "ai_cf_connect" | "ai_cf_disconnect") {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      await postJson(
        "sites",
        {
          siteId,
          intent,
          ...(intent === "ai_cf_connect"
            ? {
                zoneId: zone?.trim(),
                hostnames:
                  hosts
                    ?.split(",")
                    .map((host) => host.trim())
                    .filter(Boolean) ?? [],
                primary: primary === true,
                ...(token.trim() ? { token: token.trim() } : {}),
              }
            : {}),
        },
        "PATCH",
      );
      setToken("");
      await status.refetch();
      setZone(null);
      setHosts(null);
      setPrimary(null);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void mutate("ai_cf_connect");
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{copy.title}</CardTitle>
        <CardDescription>{copy.description}</CardDescription>
      </CardHeader>
      <CardContent>
        {status.isPending ? (
          <p role="status" className="text-sm text-muted-foreground">
            {copy.loading}
          </p>
        ) : status.isError ? (
          <p role="alert" className="text-sm text-muted-foreground">
            {copy.unavailable}
          </p>
        ) : (
          <form className="space-y-4" onSubmit={submit}>
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor={id + "-zone"}>{copy.zone}</Label>
                <Input
                  id={id + "-zone"}
                  value={zone ?? ""}
                  onChange={(event) => setZone(event.currentTarget.value)}
                  pattern="[a-fA-F0-9]{32}"
                  maxLength={32}
                  required
                  disabled={busy}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor={id + "-token"}>{copy.token}</Label>
                <Input
                  id={id + "-token"}
                  type="password"
                  autoComplete="off"
                  value={token}
                  onChange={(event) => setToken(event.currentTarget.value)}
                  maxLength={512}
                  required={
                    !status.data?.length || status.data?.[0]?.zoneId !== zone
                  }
                  disabled={busy}
                />
              </div>
              <div className="space-y-2 md:col-span-2">
                <Label htmlFor={id + "-hosts"}>{copy.hosts}</Label>
                <Input
                  id={id + "-hosts"}
                  value={hosts ?? ""}
                  onChange={(event) => setHosts(event.currentTarget.value)}
                  aria-describedby={id + "-hosts-help"}
                  required
                  disabled={busy}
                />
                <p
                  id={id + "-hosts-help"}
                  className="text-xs text-muted-foreground"
                >
                  {copy.hostsHelp}
                </p>
              </div>
            </div>
            <SettingsSwitch
              id={id + "-primary"}
              label={copy.primary}
              description={copy.primaryHelp}
              checked={primary === true}
              disabled={busy}
              onCheckedChange={setPrimary}
            />
            {!!status.data?.length && (
              <ul className="divide-y text-sm">
                {status.data.map((row) => (
                  <li
                    key={row.hostname}
                    className="flex flex-wrap items-center justify-between gap-3 py-2"
                  >
                    <span className="break-all">{row.hostname}</span>
                    <span className="text-muted-foreground">
                      {row.error
                        ? copy.syncError
                        : row.observedAt !== null
                          ? new Intl.DateTimeFormat(locale, {
                              dateStyle: "short",
                              timeStyle: "short",
                            }).format(row.observedAt)
                          : row.backfillPending
                            ? copy.backfill
                            : copy.noObservation}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {copy.saveFailed}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={busy}>
                {copy.save}
              </Button>
              {!!status.data?.length && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void mutate("ai_cf_disconnect")}
                >
                  {copy.disconnect}
                </Button>
              )}
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
