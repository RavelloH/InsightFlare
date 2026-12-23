// The original resource probe uses Node's default gzip and Brotli settings.
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { brotliCompressSync, gzipSync } from "node:zlib";

import { trackerModules } from "@insightflare/sdk-browser/assemble";
import {
  TRACKER_BUILD,
  TRACKER_FRAGMENTS,
} from "@insightflare/sdk-browser/fragments.generated";
import type {
  TrackerFeature,
  TrackerModule,
} from "@insightflare/sdk-config/plugins";
import { expect, test } from "@playwright/test";

import { pluginPatch } from "../../src/test/plugins";
import { apiRequest } from "../support/api";
import { signIn } from "../support/browser";
import type { E2eContext } from "../support/flow-context";
import { batchOneSizeFixture } from "./tracker-expansion-batch-one";
import { batchThreeSizeFixture } from "./tracker-expansion-batch-three";
import { batchTwoSizeFixture } from "./tracker-expansion-batch-two";
import { supplementalSizeFixture } from "./tracker-expansion-supplemental";

// Reuse the actual tested product configs, not empty/no-op settings.
const core = {
  ...batchOneSizeFixture,
  ...batchTwoSizeFixture,
  ...batchThreeSizeFixture,
};
const all = { ...core, ...supplementalSizeFixture };
type Extra = keyof typeof all;
const extras = Object.keys(all) as Extra[];
const coreKeys = Object.keys(core) as Extra[];
const recommended: Extra[] = [
  "notFound",
  "fileDownloads",
  "elementClick",
  "formInteraction",
  "clipboard",
  "siteSearch",
  "internalLinks",
  "htmlMedia",
];
const common = {
  visitor: true,
  hints: true,
  pageview: true,
  spa: false,
  lifecycle: true,
  click: true,
  form: true,
  debug: false,
  deferred: { max: 100, ttlSeconds: 1800 },
  queue: { batch: 10, waitMs: 100, retries: 2, max: 100 },
};
const directCommon = {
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
} as const;
const baseFeatures: TrackerFeature[] = [
  "visitor",
  "hints",
  "pageview",
  "lifecycle",
  "click",
  "form",
  "deferred",
  "queue",
];
const privateRule = "/server-only-matrix-fixture";
type Bytes = { raw: number; gzip: number; brotli: number };
type Reading = {
  bytes: Bytes;
  modules: TrackerModule[];
  features: TrackerFeature[];
};
function difference(on: Bytes, off: Bytes): Bytes {
  return {
    raw: on.raw - off.raw,
    gzip: on.gzip - off.gzip,
    brotli: on.brotli - off.brotli,
  };
}

export function registerServedSizeMatrix(x: E2eContext) {
  test("served tracker SDK size matrix covers each expansion plugin", async ({
    page,
    baseURL,
  }, info) => {
    test.skip(
      process.env.INSIGHTFLARE_E2E_SERVED_SIZE_MATRIX !== "1",
      "opt-in local Worker measurement",
    );
    test.setTimeout(240_000);
    if (!baseURL) throw Error("Isolated local Worker required");
    const { hostname, origin } = new URL(baseURL);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(hostname))
      throw Error("Loopback Worker required");
    expect(coreKeys).toHaveLength(23);
    expect(extras).toHaveLength(26);
    const gitHead = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    execFileSync("git", [
      "diff",
      "--quiet",
      "HEAD",
      "--",
      "src",
      "packages/sdk-browser/build.ts",
    ]);
    const clock = await x.e2eControlRequest<{ nowMs: number }>(
      page,
      "GET",
      "clock",
    );
    expect(clock.status).toBe(200);
    const previous = clock.payload?.data?.nowMs;
    if (previous === undefined) throw Error("Missing isolated Worker clock");
    const setClock = (nowMs: number) =>
      x.e2eControlRequest(page, "POST", "clock/set", { nowMs });
    const username = "sdk-size-fixture",
      password = "sdk-size-fixture-only";
    try {
      expect((await setClock(Date.now())).status).toBe(200);
      await signIn(page, "admin", x.adminPassword);
      const user = await apiRequest<{ team: { id: string } }>(
        page,
        "POST",
        "/api/private/admin/users",
        {
          username,
          password,
          name: username,
          email: username + "@example.test",
          teamName: username,
          teamSlug: username,
          systemRole: "user",
        },
      );
      expect(user.status).toBe(200);
      const site = await apiRequest<{ id: string }>(
        page,
        "POST",
        "/api/private/admin/sites",
        {
          teamId: user.payload.data!.team.id,
          name: username,
          domain: "sdk-size.example.test",
          publicEnabled: false,
          publicSlug: username,
        },
      );
      expect(site.status).toBe(200);
      const siteId = site.payload.data!.id;
      await signIn(page, username, password);
      let samples = 0;
      async function measure(
        label: string,
        active: Extra[],
        alias = false,
        minimumDirect = false,
      ): Promise<Reading> {
        const features: TrackerFeature[] = minimumDirect
          ? []
          : [...baseFeatures, ...active].sort();
        const config = {
          trackingStrength: "strong",
          domainWhitelist: [hostname],
          botProtectionEnabled: false,
          trackQueryParams: false,
          trackHash: false,
          respectPrivacySignals: minimumDirect,
          pageUrlHookEnabled: false,
          ingestPathRules: {
            pathAliases: alias
              ? [{ from: privateRule, to: "/matrix-target" }]
              : [],
          },
          plugins: pluginPatch({
            outbound: false,
            vitals: false,
            ...(minimumDirect ? directCommon : common),
            ...Object.fromEntries(
              extras.map((k) => [k, active.includes(k) ? all[k] : false]),
            ),
          }),
        };
        const save = await apiRequest<{
          ingestPathRules?: typeof config.ingestPathRules;
        }>(page, "POST", "/api/private/admin/site-config", { siteId, config });
        expect(save.status, label).toBe(200);
        if (alias)
          expect(save.payload.data?.ingestPathRules).toEqual(
            config.ingestPathRules,
          );
        const response = await page.request.get(
          origin + "/script.js?siteId=" + encodeURIComponent(siteId),
          {
            headers: {
              referer: origin + "/fixture",
              "accept-encoding": "identity",
            },
            maxRedirects: 0,
          },
        );
        try {
          expect(response.status(), label).toBe(200);
          const header = response.headers()["x-insightflare-sdk"] ?? "";
          expect(
            header.startsWith("7; build=" + TRACKER_BUILD + "; features="),
            label,
          ).toBe(true);
          const reported = header
            .slice(header.indexOf("; features=") + 11)
            .split(",")
            .filter(Boolean)
            .sort();
          expect(reported, label).toEqual(features);
          const body = await response.body(),
            text = body.toString("utf8");
          const modules = trackerModules(features, minimumDirect);
          // Match the ENTIRE compiled body. This verifies absence as well as presence, even for shared helpers.
          const jsPrefix =
            "(cfg=>{" +
            modules
              .map(
                (m) =>
                  TRACKER_FRAGMENTS[
                    m === "kernel" && !modules.includes("observation")
                      ? "kernelPlain"
                      : m
                  ],
              )
              .join("") +
            "})(";
          expect(
            text.startsWith(jsPrefix) && text.endsWith(");\n"),
            label + ": exact module closure",
          ).toBe(true);
          const publicConfig: unknown = JSON.parse(
            text.slice(jsPrefix.length, -3),
          );
          if (!publicConfig || typeof publicConfig !== "object")
            throw Error("Missing SDK config");
          const unexpected = extras.filter(
            (key) => !active.includes(key) && Object.hasOwn(publicConfig, key),
          );
          expect(unexpected, label + ": disabled config keys").toEqual([]);
          expect(
            text.includes(privateRule),
            label + ": no server-only rule in client",
          ).toBe(false);
          samples++;
          return {
            features,
            modules,
            bytes: {
              raw: body.length,
              gzip: gzipSync(body).length,
              brotli: brotliCompressSync(body).length,
            },
          };
        } finally {
          await response.dispose();
        }
      }
      const base = await measure("base", []),
        rec = await measure("recommended", recommended);
      const fullCore = await measure("core", coreKeys),
        full = await measure("core+supplemental", extras);
      const rows = [];
      for (const key of extras) {
        const only = await measure("only:" + key, [key]);
        const without = await measure(
          "full-minus:" + key,
          extras.filter((x) => x !== key),
        );
        rows.push({
          key,
          group: coreKeys.includes(key) ? "core" : "supplemental",
          standaloneScript: only.bytes,
          standaloneIncrement: difference(only.bytes, base.bytes),
          fullWithoutScript: without.bytes,
          fullMarginalIncrement: difference(full.bytes, without.bytes),
          newlyShippedWhenAlone: only.modules.filter(
            (m) => !base.modules.includes(m),
          ),
          removedFromFullWithoutPlugin: full.modules.filter(
            (m) => !without.modules.includes(m),
          ),
        });
      }
      const policy = await measure("server-only-alias", [], true),
        repeat = await measure("base-repeat", []);
      expect(policy.modules).toEqual(base.modules);
      expect(policy.bytes.raw).toBe(base.bytes.raw);
      expect(repeat.bytes.raw).toBe(base.bytes.raw);
      const minDirect = await measure("minimum-manual-direct", [], false, true);
      expect(minDirect.features).toEqual([]);
      expect(minDirect.modules).toEqual(["kernel", "privacySignals", "boot"]);
      expect(samples).toBe(59);
      const artifact = {
        version: 1,
        gitHead,
        trackerBuild: TRACKER_BUILD,
        node: process.version,
        zlib: process.versions.zlib,
        method:
          "One fresh synthetic private site; 58 comparable expansion profiles and one minimum Direct profile from real loopback Worker /script.js. Fixed Worker clock and site/IP; SDK bytes never executed or stored.",
        compression:
          "Decoded response body; Node gzipSync and brotliCompressSync defaults, as in the resource probe. Signed script/policy bytes included; small compressed variation across sites/runs is possible.",
        semantics:
          "Each delta includes actual embedded settings and shared dependencies. Standalone and full-minus measurements answer different questions; neither set of deltas may be summed to get full size.",
        limits:
          "Not HTTP wire cost, provider billing, traffic/collection, CPU or memory. CMP adds code even though it does not emit its own event. A pure server-side path alias is a separate zero-client-code control, not a 27th plugin.",
        common,
        fixtureInput: all,
        recommended,
        baseline: base,
        recommendedProfile: rec,
        fullCore,
        fullWithSupplemental: full,
        minimumDirect: {
          ...minDirect,
          mode: "manual-only; no optional collection, queue or deferred; respects DNT",
        },
        samples,
        controls: {
          baseRepeat: repeat.bytes,
          withinRunDrift: difference(repeat.bytes, base.bytes),
          serverOnlyAlias: policy.bytes,
          serverOnlyDelta: difference(policy.bytes, base.bytes),
        },
        rows,
      };
      const file = info.outputPath("served-sdk-size-matrix.json");
      await writeFile(file, JSON.stringify(artifact, null, 2), "utf8");
      await info.attach("served-sdk-size-matrix", {
        path: file,
        contentType: "application/json",
      });
    } finally {
      expect((await setClock(previous)).status).toBe(200);
    }
  });
}
