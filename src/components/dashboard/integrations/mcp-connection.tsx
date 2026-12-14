import { useState } from "react";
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
import { Disclosure } from "@insightflare/ui/disclosure";
import { Input } from "@insightflare/ui/input";
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from "@insightflare/ui/responsive-dialog";
import { Spinner } from "@insightflare/ui/spinner";
import {
  RiApps2Line,
  RiArrowRightSLine,
  RiClaudeFill,
  RiCodeBoxLine,
  RiCursorAiFill,
  RiExternalLinkLine,
  RiFileCodeLine,
  RiFileCopyLine,
  RiGeminiFill,
  RiKey2Line,
  RiOpenaiFill,
  RiPlugLine,
  RiRobot2Line,
  RiShieldCheckLine,
  RiTerminalBoxLine,
} from "@remixicon/react";
import { toast } from "sonner";

import type { AppMessages } from "@/lib/i18n/messages";
import Link from "@/lib/router";

type Copy = AppMessages["integrations"];
type ClientId =
  | "chatgpt"
  | "claude"
  | "gemini"
  | "codex"
  | "claude-code"
  | "cursor"
  | "vscode"
  | "gemini-cli"
  | "opencode"
  | "hermes"
  | "openclaw"
  | "other";
const clients = [
  {
    id: "chatgpt",
    name: "ChatGPT",
    group: 0,
    icon: RiOpenaiFill,
    docs: "https://developers.openai.com/plugins/build/app-quickstart",
  },
  { id: "claude", name: "Claude", group: 0, icon: RiClaudeFill },
  {
    id: "gemini",
    name: "Gemini",
    group: 0,
    icon: RiGeminiFill,
    docs: "https://developers.google.com/connected-apps/mcp/dev-mode/usage",
  },
  {
    id: "codex",
    name: "Codex",
    group: 1,
    icon: RiOpenaiFill,
    docs: "https://developers.openai.com/learn/docs-mcp",
  },
  { id: "claude-code", name: "Claude Code", group: 1, icon: RiClaudeFill },
  { id: "cursor", name: "Cursor", group: 1, icon: RiCursorAiFill },
  {
    id: "vscode",
    name: "VS Code",
    group: 1,
    icon: RiCodeBoxLine,
    docs: "https://code.visualstudio.com/docs/agent-customization/mcp-servers",
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    group: 1,
    icon: RiGeminiFill,
    docs: "https://google-gemini.github.io/gemini-cli/docs/tools/mcp-server.html",
  },
  {
    id: "opencode",
    name: "OpenCode",
    group: 1,
    icon: RiTerminalBoxLine,
    docs: "https://opencode.ai/docs/mcp-servers/",
  },
  {
    id: "hermes",
    name: "Hermes Agent",
    group: 2,
    icon: RiRobot2Line,
    docs: "https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/mcp.md",
  },
  {
    id: "openclaw",
    name: "OpenClaw",
    group: 2,
    icon: RiRobot2Line,
    docs: "https://docs.openclaw.ai/cli/mcp/transports",
  },
  { id: "other", name: "", group: 2, icon: RiPlugLine },
] as const satisfies ReadonlyArray<{
  id: ClientId;
  name: string;
  group: number;
  icon: typeof RiPlugLine;
  docs?: string;
}>;
export function getMcpClientIcon(type?: string) {
  return clients.find((client) => client.id === type)?.icon ?? RiApps2Line;
}
export function McpClientIcon({
  type,
  className = "size-5",
}: {
  type?: string;
  className?: string;
}) {
  const Icon = getMcpClientIcon(type);
  return <Icon className={className} aria-hidden />;
}
async function copy(value: string, t: Copy) {
  try {
    await navigator.clipboard.writeText(value);
    toast.success(t.copied);
  } catch {
    toast.error(t.failed);
  }
}
function CopyField({
  value,
  label,
  t,
}: {
  value: string;
  label: string;
  t: Copy;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Input
        readOnly
        aria-label={label}
        value={value}
        className="min-w-0 flex-1 font-mono text-xs"
        onFocus={(e) => e.currentTarget.select()}
      />
      <Button variant="outline" onClick={() => void copy(value, t)}>
        <RiFileCopyLine data-icon="inline-start" />
        {t.copy}
      </Button>
    </div>
  );
}
function configFor(id: ClientId, url: string) {
  switch (id) {
    case "codex":
      return "codex mcp add insightflare --url " + url;
    case "claude-code":
      return "claude mcp add --transport http insightflare " + url;
    case "gemini-cli":
      return "gemini mcp add --transport http insightflare " + url;
    case "hermes":
      return "hermes mcp add insightflare --url " + url + " --auth oauth";
    case "openclaw":
      return (
        "openclaw mcp set insightflare '" +
        JSON.stringify({ url, transport: "streamable-http", auth: "oauth" }) +
        "'\nopenclaw mcp login insightflare"
      );
    case "cursor":
      return JSON.stringify({ mcpServers: { insightflare: { url } } }, null, 2);
    case "vscode":
      return JSON.stringify(
        { servers: { insightflare: { type: "http", url } } },
        null,
        2,
      );
    case "opencode":
      return JSON.stringify(
        { mcp: { insightflare: { type: "remote", url, enabled: true } } },
        null,
        2,
      );
    default:
      return null;
  }
}
type Status = "loading" | "error" | "ready" | "disabled" | "domain";
export function McpConnection({
  messages,
  locale,
  url,
  currentUrl,
  status,
  demo,
  admin,
  keyLink,
  retry,
}: {
  messages: AppMessages;
  locale: string;
  url?: string;
  currentUrl?: string;
  status: Status;
  demo: boolean;
  admin: boolean;
  keyLink?: string;
  retry: () => void;
}) {
  const t = messages.integrations;
  const [selected, setSelected] = useState<ClientId>("chatgpt");
  const [open, setOpen] = useState(false);
  const [diagnostic, setDiagnostic] = useState<
    "idle" | "checking" | "ok" | "error"
  >("idle");
  const client = clients.find((c) => c.id === selected) ?? clients[0];
  const ready = status === "ready";
  const code = url && ready ? configFor(selected, url) : null;
  const guide =
    selected === "chatgpt"
      ? t.chat
      : selected === "claude"
        ? t.claude
        : selected === "gemini"
          ? t.geminiGuide
          : selected === "cursor" ||
              selected === "vscode" ||
              selected === "opencode"
            ? t.mcpConfigHint
            : code
              ? t.mcpCommandHint
              : t.instructions;
  const statusText =
    status === "ready"
      ? t.oauthReady
      : status === "disabled"
        ? t.oauthDisabled
        : status === "domain"
          ? t.domain
          : status === "error"
            ? t.unavailable
            : t.loading;
  const settingsHref =
    "/" + locale + "/app/manage/system-settings#instance-info";
  const publicHref = url
    ? new URL("/" + locale + "/app/integrations", url).href
    : undefined;
  async function diagnose() {
    if (
      !ready ||
      !url ||
      demo ||
      new URL(url).origin !== window.location.origin
    )
      return;
    setDiagnostic("checking");
    try {
      const origin = new URL(url).origin;
      const [a, b] = await Promise.all(
        [
          "/.well-known/oauth-authorization-server",
          "/.well-known/oauth-protected-resource/mcp",
        ].map((path) =>
          fetch(origin + path, {
            credentials: "omit",
            cache: "no-store",
            redirect: "error",
            signal: AbortSignal.timeout(5000),
          }),
        ),
      );
      if (!a.ok || !b.ok) throw Error("metadata");
      const [authorization, protectedResource] = await Promise.all([
        a.json(),
        b.json(),
      ]);
      if (
        !authorization ||
        typeof authorization !== "object" ||
        !protectedResource ||
        typeof protectedResource !== "object"
      )
        throw Error("metadata");
      const as = authorization as Record<string, unknown>,
        rs = protectedResource as Record<string, unknown>;
      if (
        as.issuer !== origin ||
        rs.resource !== url ||
        !Array.isArray(rs.authorization_servers) ||
        !rs.authorization_servers.includes(origin)
      )
        throw Error("binding");
      setDiagnostic("ok");
    } catch {
      setDiagnostic("error");
    }
  }
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-2">
            <RiPlugLine className="size-4" />
            {t.server}
            <span
              className={
                "ml-auto text-xs font-normal " +
                (ready ? "text-success-text" : "text-muted-foreground")
              }
            >
              {statusText}
            </span>
          </CardTitle>
          <CardDescription>{t.mcpIntro}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <AutoResizer initial={false} duration={0.24}>
            <AutoTransition
              initial={false}
              transitionKey={status}
              type="fade"
              duration={0.16}
            >
              {ready && url ? (
                <CopyField value={url} label={t.server} t={t} />
              ) : status === "loading" ? (
                <div className="flex h-16 items-center justify-center">
                  <Spinner />
                </div>
              ) : status === "error" ? (
                <Button variant="outline" onClick={retry}>
                  {t.retry}
                </Button>
              ) : (
                <div className="space-y-2">
                  <p className="text-sm">
                    {status === "domain"
                      ? t.domain
                      : admin
                        ? t.instanceSetupHint
                        : t.contactAdmin}
                  </p>
                  {status === "domain" && publicHref ? (
                    <Button asChild>
                      <a href={publicHref}>
                        {t.openDomain}
                        <RiExternalLinkLine data-icon="inline-end" />
                      </a>
                    </Button>
                  ) : admin ? (
                    <Button asChild>
                      <Link href={settingsHref}>
                        {t.goToSettings}
                        <RiArrowRightSLine data-icon="inline-end" />
                      </Link>
                    </Button>
                  ) : null}
                </div>
              )}
            </AutoTransition>
          </AutoResizer>
          <p className="text-xs text-muted-foreground">
            Streamable HTTP · OAuth / API Key
          </p>
          <Disclosure title={t.apiKeyConnect}>
            <p>{t.keyHint}</p>
            {currentUrl && (!ready || currentUrl !== url) ? (
              <CopyField value={currentUrl} label={t.server} t={t} />
            ) : null}
            {keyLink ? (
              <Button variant="outline" asChild>
                <Link href={keyLink}>
                  <RiKey2Line data-icon="inline-start" />
                  {messages.teamManagement.apiKeys.title}
                  <RiArrowRightSLine data-icon="inline-end" />
                </Link>
              </Button>
            ) : (
              <p>{t.askTeam}</p>
            )}
          </Disclosure>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <RiApps2Line className="size-4" />
            {t.connect}
          </CardTitle>
          <CardDescription>{t.clientPickerHint}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {[t.clientAssistants, t.clientDevelopment, t.clientAgents].map(
            (group, index) => (
              <section key={index} className="space-y-2">
                <h3 className="text-xs font-medium text-muted-foreground">
                  {group}
                </h3>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
                  {clients
                    .filter((c) => c.group === index)
                    .map((c) => (
                      <Button
                        key={c.id}
                        type="button"
                        variant="outline"
                        className="h-11 min-w-0 justify-start gap-2 px-3 text-xs"
                        disabled={!ready}
                        onClick={() => {
                          setSelected(c.id);
                          setOpen(true);
                        }}
                      >
                        <c.icon className="size-4 shrink-0" />
                        <span className="min-w-0 flex-1 truncate text-left">
                          {c.name || t.other}
                        </span>
                        <RiArrowRightSLine className="size-3 text-muted-foreground" />
                      </Button>
                    ))}
                </div>
              </section>
            ),
          )}
          {!ready && status !== "loading" ? (
            <p className="text-xs text-muted-foreground">
              {t.oauthGuideUnavailable}
            </p>
          ) : null}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <RiRobot2Line className="size-4" />
            {t.mcpExamples}
          </CardTitle>
          <CardDescription>{t.mcpExamplesHint}</CardDescription>
        </CardHeader>
        <CardContent className="divide-y">
          {[
            t.promptTraffic,
            t.promptSources,
            t.promptDevices,
            t.promptPages,
          ].map((prompt) => (
            <div
              key={prompt}
              className="flex items-center justify-between gap-3 py-2"
            >
              <p className="min-w-0 text-xs leading-relaxed">{prompt}</p>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t.copy}
                onClick={() => void copy(prompt, t)}
              >
                <RiFileCopyLine />
              </Button>
            </div>
          ))}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <RiFileCodeLine className="size-4" />
            {t.mcpHelp}
          </CardTitle>
        </CardHeader>
        <CardContent className="-my-2">
          <Disclosure title={t.mcpAuthHelp} border={false}>
            <p className="text-xs text-muted-foreground">{t.instructions}</p>
            <p className="text-xs text-muted-foreground">{t.authorize}</p>
            {demo ? (
              <Button variant="outline" asChild>
                <a
                  href={"/authorize?preview=1&locale=" + locale}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {t.previewConsent}
                  <RiExternalLinkLine data-icon="inline-end" />
                </a>
              </Button>
            ) : null}
          </Disclosure>
          <Disclosure title={t.mcpToolsHelp}>
            <p className="text-xs text-muted-foreground">{t.mcpToolsHint}</p>
            <code className="text-xs">
              get_help · discover · query · query_batch
            </code>
          </Disclosure>
          <Disclosure title={t.mcpDiagnostic}>
            <p className="text-xs text-muted-foreground">
              {t.mcpDiagnosticHint}
            </p>
            <Button
              variant="outline"
              disabled={!ready || demo || diagnostic === "checking"}
              onClick={() => void diagnose()}
            >
              {diagnostic === "checking" ? <Spinner /> : <RiShieldCheckLine />}
              {t.mcpCheck}
            </Button>
            {diagnostic === "ok" || diagnostic === "error" ? (
              <p role="status" className="text-xs">
                {diagnostic === "ok" ? t.mcpCheckOk : t.mcpCheckFailed}
              </p>
            ) : null}
            {demo ? (
              <p className="text-xs text-muted-foreground">
                {t.mcpDiagnosticDemo}
              </p>
            ) : null}
          </Disclosure>
          <Disclosure title={t.developer}>
            {[
              {
                name: "OpenAPI",
                path: "/.well-known/openapi.json",
                desc: t.openapiHint,
              },
              {
                name: "Skills",
                path: "/.well-known/skills.json",
                desc: t.skillsHint,
              },
            ].map((item) => (
              <div
                key={item.name}
                className="flex flex-wrap items-center gap-2 py-2"
              >
                <RiFileCodeLine className="size-5" />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium">{item.name}</p>
                  <p className="text-xs text-muted-foreground">{item.desc}</p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    void copy(
                      new URL(item.path, window.location.origin).href,
                      t,
                    )
                  }
                >
                  <RiFileCopyLine />
                  {t.copy}
                </Button>
                <Button variant="ghost" size="icon-sm" asChild>
                  <a
                    href={item.path}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={item.name}
                  >
                    <RiExternalLinkLine />
                  </a>
                </Button>
              </div>
            ))}
          </Disclosure>
        </CardContent>
      </Card>
      <ResponsiveDialog open={open} onOpenChange={setOpen}>
        <ResponsiveDialogContent desktopClassName="max-w-lg">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle icon={client.icon}>
              {client.name || t.other}
            </ResponsiveDialogTitle>
            <ResponsiveDialogDescription>
              {t.connect}
            </ResponsiveDialogDescription>
          </ResponsiveDialogHeader>
          <ResponsiveDialogBody>
            <AutoResizer initial={false}>
              <AutoTransition
                initial={false}
                transitionKey={selected}
                type="fade"
              >
                <div className="space-y-4 text-xs leading-relaxed">
                  {url ? (
                    <CopyField value={url} label={t.server} t={t} />
                  ) : null}
                  <p>{guide}</p>
                  {code ? (
                    <div className="space-y-2">
                      <pre className="whitespace-pre-wrap break-all bg-muted p-3 text-xs">
                        {code}
                      </pre>
                      <Button
                        variant="outline"
                        onClick={() => void copy(code, t)}
                      >
                        <RiFileCopyLine />
                        {t.copyConfig}
                      </Button>
                    </div>
                  ) : null}
                  <p>{t.authorize}</p>
                  <p className="text-xs text-muted-foreground">
                    {t.clientCompatibilityHint}
                  </p>
                  {"docs" in client && client.docs ? (
                    <Button variant="outline" asChild>
                      <a
                        href={client.docs}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {t.clientDocs}
                        <RiExternalLinkLine data-icon="inline-end" />
                      </a>
                    </Button>
                  ) : null}
                </div>
              </AutoTransition>
            </AutoResizer>
          </ResponsiveDialogBody>
        </ResponsiveDialogContent>
      </ResponsiveDialog>
    </div>
  );
}
