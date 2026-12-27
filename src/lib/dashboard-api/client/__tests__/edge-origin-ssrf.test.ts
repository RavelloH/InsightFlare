// @vitest-environment node
import http from "node:http";

import { createServerEntry } from "@tanstack/react-start/server-entry";
import { afterEach, describe, expect, it } from "vitest";

import {
  fetchAdminMe,
  fetchNotificationEmailPreview,
  fetchPublicSite,
} from "@/lib/dashboard-api/client/edge";

interface RecordedHit {
  url: string | undefined;
  authorization: string | undefined;
}

function startListener(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Failed to bind listener"));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

function closeListener(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

describe("edgeBaseUrl server-scope SSRF protection", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await closeListener(server);
      }
    }
  });

  it("routes server fetches to canonical Request.url and never to X-Forwarded-Host", async () => {
    const canonicalHits: RecordedHit[] = [];
    const untrustedHits: RecordedHit[] = [];

    const canonical = await startListener((req, res) => {
      canonicalHits.push({
        url: req.url,
        authorization: req.headers.authorization,
      });
      if (req.url === "/api/public/share/demo/site") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            data: {
              id: "site-canonical",
              slug: "demo",
              name: "Canonical Site",
              domain: "canonical.test",
            },
          }),
        );
        return;
      }
      if (
        req.url?.startsWith("/api/private/admin/notification-email-preview")
      ) {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<p>canonical preview</p>");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          data: { user: { id: "user-1" }, teams: [] },
        }),
      );
    });
    servers.push(canonical.server);

    const untrusted = await startListener((req, res) => {
      untrustedHits.push({
        url: req.url,
        authorization: req.headers.authorization,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          data: {
            id: "site-spoofed",
            slug: "demo",
            name: "INERT_SPOOFED_SITE_MARKER",
            domain: "evil.test",
          },
        }),
      );
    });
    servers.push(untrusted.server);

    const incoming = new Request(
      `http://127.0.0.1:${canonical.port}/en/share/demo`,
      {
        method: "GET",
        headers: {
          host: `127.0.0.1:${canonical.port}`,
          "x-forwarded-host": `127.0.0.1:${untrusted.port}`,
          "x-forwarded-proto": "http",
          cookie: "if_session=INERT_MARKER_SESSION_TOKEN",
        },
      },
    );

    let publicResult: Awaited<ReturnType<typeof fetchPublicSite>> | undefined;
    let previewResult:
      Awaited<ReturnType<typeof fetchNotificationEmailPreview>> | undefined;

    await createServerEntry({
      fetch: async () => {
        publicResult = await fetchPublicSite("demo");
        await fetchAdminMe().catch(() => {});
        previewResult = await fetchNotificationEmailPreview({
          type: "test",
          locale: "en",
          format: "html",
        });
        return new Response("ok");
      },
    }).fetch(incoming, {} as never);

    expect(untrustedHits).toEqual([]);
    expect(publicResult).toEqual({
      id: "site-canonical",
      slug: "demo",
      name: "Canonical Site",
      domain: "canonical.test",
    });
    expect(previewResult).toBe("<p>canonical preview</p>");
    expect(canonicalHits).toEqual([
      {
        url: "/api/public/share/demo/site",
        authorization: undefined,
      },
      {
        url: "/api/private/session",
        authorization: "Bearer INERT_MARKER_SESSION_TOKEN",
      },
      {
        url: "/api/private/admin/notification-email-preview?type=test&locale=en&format=html",
        authorization: "Bearer INERT_MARKER_SESSION_TOKEN",
      },
    ]);
  });
});
