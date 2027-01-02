import { cpus as osCpus } from "node:os";
import process from "node:process";

import path from "path";
import { defineConfig } from "vitest/config";
import { parse } from "yaml";

import { BalancedCISequencer } from "./scripts/ci-test-sequencer.ts";

// Keep the test pool bounded on high-core machines.  V8 coverage writes one
// temporary file per worker; an unbounded pool makes that merge flaky under
// the full check and can also starve the integration tests of CPU.
const VITEST_MAX_WORKERS = Math.min(4, Math.max(1, osCpus().length));

// Vitest must not inherit the shell's production mode. React 19 deliberately
// omits act() from its production export; tests require its development export.
process.env.NODE_ENV = "test";

// Vitest 4 removed environmentMatchGlobs; use disjoint projects so Node's
// built-in modules (node:sqlite/async_hooks) are never browser-externalized.
const NODE_TEST_SCOPES = [
  "src/lib/edge/**",
  "src/lib/api-v1/**",
  "src/lib/hono/**",
  "src/lib/db/**",
  "src/lib/notifications/edge/**",
  "scripts/**",
  "docker/runtime/**",
  "src/__tests__/middleware.test.ts",
];
const NODE_TEST_FILES = [
  ...NODE_TEST_SCOPES.slice(0, -1).map(
    (scope) => `${scope}/*.{test,spec}.{ts,tsx,js,jsx}`,
  ),
  NODE_TEST_SCOPES[NODE_TEST_SCOPES.length - 1],
];

export default defineConfig({
  plugins: [
    {
      name: "yaml-as-json",
      transform(code, id) {
        if (!/\.ya?ml$/.test(id)) return null;
        return {
          code: `export default ${JSON.stringify(parse(code))};`,
          map: null,
        };
      },
    },
  ],
  test: {
    environment: "happy-dom",
    globalSetup: ["./scripts/vitest-global-setup.ts"],
    projects: [
      {
        extends: true,
        test: {
          name: "node",
          environment: "node",
          // Isolate native node:sqlite and V8 coverage from shared worker threads on Windows.
          pool: process.platform === "win32" ? "forks" : "threads",
          include: NODE_TEST_FILES,
        },
      },
      {
        extends: true,
        test: {
          name: "dom",
          environment: "happy-dom",
          setupFiles: ["./src/test/setup-react-act.ts"],
          include: ["**/*.{test,spec}.{ts,tsx,js,jsx}"],
          exclude: NODE_TEST_SCOPES,
        },
      },
    ],
    environmentOptions: {
      happyDOM: {
        // Keep URL parsing deterministic across local and Linux CI runs. Without
        // an explicit origin, happy-dom may start at about:blank, whose pathname
        // is "blank" and makes history.replaceState-based browser tests flaky.
        url: "http://localhost:3000/",
      },
    },
    globals: true,
    pool: "threads",
    maxWorkers: VITEST_MAX_WORKERS,
    ...(process.env.INSIGHTFLARE_CI_BALANCED_SHARDS === "1"
      ? { sequence: { sequencer: BalancedCISequencer } }
      : {}),
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
      "@insightflare/server": path.resolve(
        import.meta.dirname,
        "./packages/sdk-server/src/index.ts",
      ),
      "cloudflare:workers": path.resolve(
        import.meta.dirname,
        "./src/test/shims/cloudflare-workers.ts",
      ),
      "#quickjs.wasm": path.resolve(
        import.meta.dirname,
        "./src/test/shims/quickjs-wasm.ts",
      ),
    },
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.cache/**",
      "**/.tmp/**",
      "**/e2e/**",
      "**/plan/**",
    ],
    coverage: {
      thresholds: {
        statements: 95,
        branches: 88,
        functions: 98,
        lines: 96,
      },
      include: [
        // The default project measures server/business logic only. UI route
        // modules and the browser SDK are measured by separate coverage
        // projects so their execution model does not distort this aggregate.
        "src/components/dashboard/**/*.ts",
        "src/hooks/**/*.ts",
        "src/lib/**/*.ts",
        "packages/sdk-core/src/**/*.ts",
        "packages/sdk-config/src/**/*.ts",
        "packages/sdk-server/src/**/*.ts",
        "src/schemas/**/*.ts",
        "src/middleware.ts",
      ],
      exclude: [
        "src/**/*.d.ts",
        "packages/**/*.d.ts",
        "src/**/*.test.{ts,tsx}",
        "src/**/*.spec.{ts,tsx}",
        "src/**/__tests__/**",
        // Reserve React route/component coverage for a separate UI project;
        // keep browser rendering out of the server/business aggregate.
        "src/routes/**",
        "src/components/**/*.tsx",
        "src/app/.well-known/**",
        "src/**/types.ts",
        "src/**/*types*.ts",
        "src/**/core.ts",
        "src/**/technology.ts",
        "src/**/fact-builder.ts",
        "src/**/analytics.ts",
        "src/**/management.ts",
        "src/lib/i18n/messages.ts",
        "src/lib/i18n/generated/**",
        "src/lib/dashboard-api/contract/types/**",
        // Hono route registration is covered through endpoint integration tests;
        // keep its large callback matrix out of the global query-logic budget.
        "src/lib/hono/routes/v1/site-analytics.ts",
        // API v1 provider assembly is a source-wiring matrix; operation
        // behavior is covered by the handler and route integration suites.
        "src/lib/edge/analytics/composition/api-v1-provider-registry.ts",
        "src/lib/demo/data/site-profiles-types.ts",
        "src/lib/demo/realtime/handler.ts",
        "src/lib/edge/ingest/flush-types.ts",
        "src/lib/edge/ingest/types.ts",
        "src/lib/demo/realtime/events-helpers.ts",
        "src/lib/system-performance.ts",
        "src/components/dashboard/site-pages/use-dashboard-query.ts",
        // The query provider is browser orchestration. Its hydration and
        // route-sync behavior has a focused component test, while its broad
        // control-state matrix is not part of the global query coverage budget.
        "src/components/dashboard/dashboard-query-provider.tsx",
        // Browser-only perception persistence and authorization lifecycle are
        // validated through focused unit and Playwright integration tests.
        "src/lib/perception-search/index.ts",
        "src/lib/perception-search/runtime.ts",
      ],
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
      "@insightflare/server": path.resolve(
        import.meta.dirname,
        "./packages/sdk-server/src/index.ts",
      ),
      "cloudflare:workers": path.resolve(
        import.meta.dirname,
        "./src/test/shims/cloudflare-workers.ts",
      ),
      "#quickjs.wasm": path.resolve(
        import.meta.dirname,
        "./src/test/shims/quickjs-wasm.ts",
      ),
    },
  },
});
