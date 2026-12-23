import { TRACKER_FRAGMENTS } from "@insightflare/sdk-browser/fragments.generated";
import { expect, test } from "@playwright/test";

import type { EventRecordDetailData } from "../../src/lib/dashboard-api/contract/types/events";
import { pluginPatch } from "../../src/test/plugins";
import { apiRequest } from "../support/api";
import { signIn } from "../support/browser";
import type { E2eContext } from "../support/flow-context";

const profilePath = "/fixture-url-target-source-private";
const privateCanary = "targetHookNeverCollect";
const internalAlias = "/approved-link-alias";
const downloadAlias = "/approved-file-alias.pdf";
const enabledFeatures = {
  internalLinks: {
    paths: ["/actual-guide", internalAlias, "/bad-link-output"],
    hosts: [],
    keys: [],
  },
  fileDownloads: {
    allowedPaths: ["/actual-file.pdf", downloadAlias, "/bad-file-output.pdf"],
    excludedPaths: [],
    extensions: ["pdf"],
    fileKeys: [],
  },
};

const links = [
  ["internal", "/actual-guide"],
  ["download", "/actual-file.pdf"],
  ["bad-link-input", "/raw-unapproved-guide"],
  ["bad-file-input", "/raw-unapproved-file.pdf"],
  ["bad-link-output", "/bad-link-output"],
  ["bad-file-output", "/bad-file-output.pdf"],
] as const;

type WireEvent = {
  name: string;
  recordId: string;
  context: { pathname: string };
  properties: Record<string, unknown>;
};

function fixture(siteId: string) {
  const anchors = links
    .map(([id, path]) => {
      const href = path + "?private=" + privateCanary + "#" + privateCanary;
      return `<a id="${id}" href="${href}">${id}</a>`;
    })
    .join("<br>");
  return `<!doctype html><meta charset="utf-8"><script>
    window.hookInput = [];
    window.trustedEvents = [];
    window.insightflareOptions = {transformUrl(url, ctx) {
      window.hookInput.push([ctx.type,url.href]);
      if (url.pathname.startsWith("/bad-")) return "/unapproved-hook-output";
      return ctx.type === "internal" ? "${internalAlias}" : "${downloadAlias}";
    }};
    </script>
    <script src="/script.js?siteId=${encodeURIComponent(siteId)}"></script>
    ${anchors}
    <script>document.querySelectorAll("a").forEach(a => a.addEventListener("click", e => {
      window.trustedEvents.push([a.id,e.isTrusted]);
      e.preventDefault();
    }));</script>`;
}

export function registerTrackerUrlTargetHook(x: E2eContext) {
  test("explicit URL target hook rewrites only approved browser link and download paths", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(105_000);
    if (!baseURL) throw Error("local E2E URL required");
    const { origin, hostname } = new URL(baseURL);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(hostname))
      throw Error("not local");
    const oldClock = await x.e2eControlRequest<{ nowMs: number }>(
      page,
      "GET",
      "clock",
    );
    const before = oldClock.payload?.data?.nowMs;
    if (before === undefined) throw Error("missing fixture clock");
    const clock = (nowMs: number) =>
      x.e2eControlRequest(page, "POST", "clock/set", { nowMs });
    const now = Date.now();
    const username = "url-target-hook-owner";
    const password = "fixture-url-target-only";
    try {
      expect((await clock(now)).status).toBe(200);
      await signIn(page, "admin", x.adminPassword);
      const user = await apiRequest<{ team: { id: string } }>(
        page,
        "POST",
        "/api/private/admin/users",
        {
          email: username + "@example.test",
          name: username,
          password,
          systemRole: "user",
          teamName: username,
          teamSlug: username,
          username,
        },
      );
      expect(user.status).toBe(200);
      const siteIds: string[] = [];
      for (const label of ["enabled", "disabled"]) {
        const name = "url-target-hook-" + label;
        const res = await apiRequest<{ id: string }>(
          page,
          "POST",
          "/api/private/admin/sites",
          {
            teamId: user.payload.data!.team.id,
            name,
            domain: name + ".example.test",
            publicEnabled: false,
            publicSlug: name,
          },
        );
        expect(res.status).toBe(200);
        siteIds.push(res.payload.data!.id);
      }
      await signIn(page, username, password);
      const [enabled, disabled] = siteIds;
      const save = async (siteId: string, hook: boolean, features = true) => {
        const result = await apiRequest(
          page,
          "POST",
          "/api/private/admin/site-config",
          {
            siteId,
            config: {
              trackingStrength: "strong",
              domainWhitelist: [hostname],
              pageUrlHookEnabled: hook,
              trackQueryParams: true,
              trackHash: true,
              botProtectionEnabled: false,
              plugins: pluginPatch({
                outbound: false,
                vitals: false,
                visitor: false,
                hints: false,
                pageview: false,
                spa: false,
                lifecycle: false,
                click: false,
                form: false,
                debug: false,
                deferred: false,
                queue: false,
                ...(features
                  ? enabledFeatures
                  : { internalLinks: false, fileDownloads: false }),
              }),
            },
          },
        );
        expect(result.status).toBe(200);
      };
      const script = async (siteId: string) => {
        const r = await page.request.get(
          "/script.js?siteId=" + encodeURIComponent(siteId),
        );
        expect(r.status()).toBe(200);
        return r.text();
      };
      await save(enabled, true);
      await save(disabled, false);
      const [enabledScript, disabledScript] = await Promise.all([
        script(enabled),
        script(disabled),
      ]);
      for (const fragment of [
        TRACKER_FRAGMENTS.kernelUrlTargets,
        TRACKER_FRAGMENTS.internalLinksUrlHook,
        TRACKER_FRAGMENTS.fileDownloadsUrlHook,
      ]) {
        expect(enabledScript).toContain(fragment);
        expect(disabledScript).not.toContain(fragment);
      }

      const trigger = async (siteId: string, allowHook: boolean) => {
        const context = await browser.newContext({ serviceWorkers: "block" });
        try {
          const tab = await context.newPage();
          const requests: {
            referrer: string | undefined;
            records: WireEvent[];
          }[] = [];
          const status: number[] = [];
          const errors: string[] = [];
          tab.on("pageerror", (e) => errors.push(e.message));
          tab.on("response", (res) => {
            const url = new URL(res.url());
            if (url.origin === origin && url.pathname === "/submit")
              status.push(res.status());
          });
          await context.route("**/*", async (route) => {
            const request = route.request(),
              u = new URL(request.url());
            if (u.origin !== origin) return route.abort();
            if (u.pathname === profilePath)
              return route.fulfill({
                contentType: "text/html",
                body: fixture(siteId),
              });
            if (u.pathname === "/submit") {
              const payload = request.postDataJSON() as {
                siteId: string;
                records: WireEvent[];
              };
              expect(payload.siteId).toBe(siteId);
              requests.push({
                referrer: (await request.allHeaders()).referer,
                records: payload.records,
              });
            }
            return route.continue();
          });
          const href =
            origin +
            profilePath +
            "?source=" +
            privateCanary +
            "#" +
            privateCanary;
          await tab.goto(href);
          await tab.locator("#internal").press("Enter");
          for (const [id] of links.slice(1))
            await tab.locator("#" + id).click();
          for (const [id, path] of links)
            await expect(tab.locator("#" + id)).toHaveAttribute(
              "href",
              path + "?private=" + privateCanary + "#" + privateCanary,
            );
          await expect(tab).toHaveURL(href);
          const app = await tab.evaluate(() => ({
            inputs: Reflect.get(window, "hookInput") as string[][],
            trusted: Reflect.get(window, "trustedEvents") as [
              string,
              boolean,
            ][],
          }));
          expect(app.trusted).toEqual(links.map(([id]) => [id, true]));
          expect(errors).toEqual([]);
          if (!allowHook) {
            expect(app.inputs).toEqual([]);
            expect(requests).toHaveLength(0);
            expect(status).toHaveLength(0);
            return [];
          }
          expect(app.inputs).toEqual([
            ["internal", origin + "/actual-guide"],
            ["download", origin + "/actual-file.pdf"],
            ["internal", origin + "/bad-link-output"],
            ["download", origin + "/bad-file-output.pdf"],
          ]);
          await expect.poll(() => status.length).toBe(2);
          expect(status).toEqual([204, 204]);
          const rows = requests
            .flatMap((r) => r.records)
            .sort((a, b) => a.name.localeCompare(b.name));
          expect(rows).toHaveLength(2);
          expect(rows.map((row) => row.context.pathname)).toEqual([
            "/__insightflare_path_withheld__",
            "/__insightflare_path_withheld__",
          ]);
          expect(rows.map((r) => [r.name, r.properties])).toEqual([
            [
              "#file_download",
              {
                host: hostname,
                external: false,
                method: "link",
                extension: "pdf",
                path: downloadAlias,
              },
            ],
            [
              "#internal_click",
              { path: internalAlias, target: "same_tab", method: "keyboard" },
            ],
          ]);
          expect(requests.every((r) => r.referrer === undefined)).toBe(true);
          expect(JSON.stringify(rows)).not.toMatch(
            new RegExp(
              privateCanary +
                "|fixture-url-target-source-private|raw-unapproved|unapproved-hook-output",
            ),
          );
          return rows;
        } finally {
          await context.close();
        }
      };
      const rows = await trigger(enabled, true);
      await trigger(disabled, false);

      for (const row of rows) {
        await expect
          .poll(
            async () => {
              await x.flushSite(page, enabled);
              const query = new URLSearchParams({
                siteId: enabled,
                eventId: row.recordId,
                from: String(now - 300_000),
                to: String(now + 300_000),
                timeZone: "UTC",
              });
              const response = await apiRequest<EventRecordDetailData["data"]>(
                page,
                "GET",
                "/api/private/event-record-detail?" + query,
              );
              if (response.status === 404) return undefined;
              expect(response.status).toBe(200);
              const data = response.payload.data;
              if (data) {
                // Standalone events have no Visit pathname in the read model.
                expect(data.context.pathname).toBe("");
                expect(JSON.stringify(data)).not.toContain(profilePath);
                expect(JSON.stringify(data)).not.toContain(privateCanary);
              }
              return data?.eventData;
            },
            { message: "actual D1 event " + row.name },
          )
          .toMatchObject(row.properties);
      }

      await save(disabled, true, false);
      const pageOnly = await script(disabled);
      expect(pageOnly).toContain(TRACKER_FRAGMENTS.kernelUrlHook);
      expect(pageOnly).not.toContain(TRACKER_FRAGMENTS.kernelUrlTargets);
      expect(pageOnly).not.toContain(TRACKER_FRAGMENTS.internalLinksUrlHook);
      expect(pageOnly).not.toContain(TRACKER_FRAGMENTS.fileDownloadsUrlHook);
    } finally {
      expect((await clock(before)).status).toBe(200);
    }
  });
}
