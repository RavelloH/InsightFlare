import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { routeLoaderUiIsolationViolations } from "../check-architecture";

const tempDirs: string[] = [];

function createFixture(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "insightflare-arch-"));
  tempDirs.push(root);
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.join(root, relativePath);
    mkdirSync(path.dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, "utf8");
  }
  return root;
}

describe("route-loader-ui-isolation architecture rule", () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags static src/components imports referenced in route loader, beforeLoad, and head", () => {
    const root = createFixture({
      "src/components/dashboard/sample-page.tsx": `
        export function sampleQueryOptions() { return { queryKey: ["sample"] }; }
        export function SamplePage() { return null; }
      `,
      "src/components/dashboard/guard.ts": `
        export function checkGuard() { return true; }
      `,
      "src/components/dashboard/meta.ts": `
        export function buildMeta() { return []; }
      `,
      "src/routes/$locale.sample.tsx": `
        import { createFileRoute } from "@tanstack/react-router";
        import { SamplePage, sampleQueryOptions } from "@/components/dashboard/sample-page";
        import { checkGuard } from "@/components/dashboard/guard";
        import { buildMeta } from "@/components/dashboard/meta";

        export const Route = createFileRoute("/$locale/sample")({
          beforeLoad: () => {
            checkGuard();
          },
          loader: async () => {
            return sampleQueryOptions();
          },
          head: () => ({ meta: buildMeta() }),
          component: SamplePage,
        });
      `,
    });

    const violations = routeLoaderUiIsolationViolations(root);
    expect(violations).toHaveLength(3);
    expect(violations.map((v) => v.rule)).toEqual([
      "route-loader-ui-isolation",
      "route-loader-ui-isolation",
      "route-loader-ui-isolation",
    ]);
    expect(violations.map((v) => v.target).sort()).toEqual([
      "src/components/dashboard/guard.ts",
      "src/components/dashboard/meta.ts",
      "src/components/dashboard/sample-page.tsx",
    ]);
  });

  it("allows clean routes using src/lib query options, getBrowserQueryClient, and page components only in component", () => {
    const root = createFixture({
      "src/components/query-client-provider.tsx": `
        export function getBrowserQueryClient() { return { prefetchQuery: () => {} }; }
      `,
      "src/components/dashboard/sample-page.tsx": `
        export function SamplePage() { return null; }
      `,
      "src/lib/dashboard/sample-query.ts": `
        export function sampleQueryOptions() { return { queryKey: ["sample"] }; }
      `,
      "src/routes/$locale.sample.tsx": `
        import { createFileRoute } from "@tanstack/react-router";
        import { SamplePage } from "@/components/dashboard/sample-page";
        import { getBrowserQueryClient } from "@/components/query-client-provider";
        import { sampleQueryOptions } from "@/lib/dashboard/sample-query";

        export const Route = createFileRoute("/$locale/sample")({
          loader: async () => {
            void getBrowserQueryClient().prefetchQuery(sampleQueryOptions());
          },
          component: SamplePage,
        });
      `,
    });

    expect(routeLoaderUiIsolationViolations(root)).toEqual([]);
  });

  it("does not flag identifiers shadowed by dynamic imports inside beforeLoad or loader", () => {
    const root = createFixture({
      "src/components/ui-gallery/registry.ts": `
        export function findEntry(slug: string) { return slug; }
      `,
      "src/routes/$locale.ui.$slug.tsx": `
        import { createFileRoute } from "@tanstack/react-router";
        import { findEntry } from "@/components/ui-gallery/registry";

        export const Route = createFileRoute("/$locale/ui/$slug")({
          beforeLoad: async ({ params }) => {
            const { findEntry } = await import("@/components/ui-gallery/registry");
            return findEntry(params.slug);
          },
          component: function Page() {
            return findEntry("button");
          },
        });
      `,
    });

    expect(routeLoaderUiIsolationViolations(root)).toEqual([]);
  });

  it("flags indirect static component imports reached through route-local loader helpers", () => {
    const root = createFixture({
      "src/components/dashboard/events.tsx": `
        export function eventsQueryOptions() { return { queryKey: ["events"] }; }
        export function EventsPage() { return null; }
      `,
      "src/routes/$locale.events.tsx": `
        import { createFileRoute } from "@tanstack/react-router";
        import { EventsPage, eventsQueryOptions } from "@/components/dashboard/events";

        function loadEvents() {
          return eventsQueryOptions();
        }

        export const Route = createFileRoute("/$locale/events")({
          loader: () => loadEvents(),
          component: EventsPage,
        });
      `,
    });

    const violations = routeLoaderUiIsolationViolations(root);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.rule).toBe("route-loader-ui-isolation");
    expect(violations[0]?.target).toBe("src/components/dashboard/events.tsx");
  });

  it("flags component imports when route options are wrapped in parentheses, as, satisfies, or type assertions", () => {
    const root = createFixture({
      "src/components/dashboard/ui-query.tsx": `
        export function uiQueryOptions() { return { queryKey: ["ui"] }; }
        export function UiPage() { return null; }
      `,
      "src/routes/$locale.as-const.tsx": `
        import { createFileRoute } from "@tanstack/react-router";
        import { UiPage, uiQueryOptions } from "@/components/dashboard/ui-query";

        export const Route = createFileRoute("/$locale/as-const")(
          ({
            loader: () => uiQueryOptions(),
            component: UiPage,
          } as const) satisfies Record<string, unknown>,
        );
      `,
      "src/routes/$locale.type-assert.ts": `
        import { createFileRoute } from "@tanstack/react-router";
        import { UiPage, uiQueryOptions } from "@/components/dashboard/ui-query";

        export const Route = createFileRoute("/$locale/type-assert")(
          <const>({
            beforeLoad: () => uiQueryOptions(),
            component: UiPage,
          }),
        );
      `,
    });

    const violations = routeLoaderUiIsolationViolations(root);
    expect(violations).toHaveLength(2);
    expect(violations.map((v) => v.source).sort()).toEqual([
      "src/routes/$locale.as-const.tsx",
      "src/routes/$locale.type-assert.ts",
    ]);
    expect(
      violations.every((v) => v.rule === "route-loader-ui-isolation"),
    ).toBe(true);
    expect(
      violations.every(
        (v) => v.target === "src/components/dashboard/ui-query.tsx",
      ),
    ).toBe(true);
  });

  it("flags component imports introduced via statically resolvable local const options and spreads", () => {
    const root = createFixture({
      "src/components/dashboard/ui-query.tsx": `
        export function uiQueryOptions() { return { queryKey: ["ui"] }; }
        export function UiPage() { return null; }
      `,
      "src/routes/$locale.spread.tsx": `
        import { createFileRoute } from "@tanstack/react-router";
        import { UiPage, uiQueryOptions } from "@/components/dashboard/ui-query";

        const baseHooks = {
          loader: () => uiQueryOptions(),
        } as const;
        const hooks = { ...baseHooks };

        export const Route = createFileRoute("/$locale/spread")({
          ...hooks,
          component: UiPage,
        });
      `,
      "src/routes/$locale.local-var.tsx": `
        import { createFileRoute } from "@tanstack/react-router";
        import { UiPage, uiQueryOptions } from "@/components/dashboard/ui-query";

        const routeOptions = {
          head: () => ({ meta: [uiQueryOptions()] }),
          component: UiPage,
        } satisfies Record<string, unknown>;

        export const Route = createFileRoute("/$locale/local-var")(routeOptions);
      `,
    });

    const violations = routeLoaderUiIsolationViolations(root);
    expect(violations).toHaveLength(2);
    expect(violations.map((v) => v.source).sort()).toEqual([
      "src/routes/$locale.local-var.tsx",
      "src/routes/$locale.spread.tsx",
    ]);
    expect(
      violations.every(
        (v) => v.target === "src/components/dashboard/ui-query.tsx",
      ),
    ).toBe(true);
  });

  it("explicitly diagnoses unsupported dynamic route options or unresolvable spreads when static component imports exist", () => {
    const root = createFixture({
      "src/components/dashboard/ui-query.tsx": `
        export function UiPage() { return null; }
      `,
      "src/lib/route-hooks.ts": `
        export const externalHooks = { loader: () => null };
        export function buildOptions() { return { loader: () => null }; }
      `,
      "src/routes/$locale.unresolvable-spread.tsx": `
        import { createFileRoute } from "@tanstack/react-router";
        import { UiPage } from "@/components/dashboard/ui-query";
        import { externalHooks } from "@/lib/route-hooks";

        export const Route = createFileRoute("/$locale/unresolvable-spread")({
          ...externalHooks,
          component: UiPage,
        });
      `,
      "src/routes/$locale.dynamic-call.tsx": `
        import { createFileRoute } from "@tanstack/react-router";
        import { UiPage } from "@/components/dashboard/ui-query";
        import { buildOptions } from "@/lib/route-hooks";

        export const Route = createFileRoute("/$locale/dynamic-call")(
          buildOptions(),
        );
      `,
    });

    const violations = routeLoaderUiIsolationViolations(root);
    expect(violations).toHaveLength(2);
    expect(violations.map((v) => v.source).sort()).toEqual([
      "src/routes/$locale.dynamic-call.tsx",
      "src/routes/$locale.unresolvable-spread.tsx",
    ]);
    expect(
      violations.every((v) => v.rule === "route-loader-ui-isolation"),
    ).toBe(true);
    expect(
      violations.every((v) =>
        v.message.includes("cannot be statically verified"),
      ),
    ).toBe(true);
  });

  it("allows wrapped route options and statically resolvable local const spreads when hooks only use src/lib modules", () => {
    const root = createFixture({
      "src/components/query-client-provider.tsx": `
        export function getBrowserQueryClient() { return { prefetchQuery: () => {} }; }
      `,
      "src/components/dashboard/sample-page.tsx": `
        export function SamplePage() { return null; }
      `,
      "src/lib/dashboard/sample-query.ts": `
        export function sampleQueryOptions() { return { queryKey: ["sample"] }; }
      `,
      "src/routes/$locale.clean-spread.tsx": `
        import { createFileRoute } from "@tanstack/react-router";
        import { SamplePage } from "@/components/dashboard/sample-page";
        import { getBrowserQueryClient } from "@/components/query-client-provider";
        import { sampleQueryOptions } from "@/lib/dashboard/sample-query";

        const hooks = ({
          loader: async () => {
            void getBrowserQueryClient().prefetchQuery(sampleQueryOptions());
          },
        } as const) satisfies Record<string, unknown>;

        export const Route = createFileRoute("/$locale/clean-spread")(
          ({
            ...hooks,
            component: SamplePage,
          } as const),
        );
      `,
    });

    expect(routeLoaderUiIsolationViolations(root)).toEqual([]);
  });
});
