import { cpus as osCpus } from "node:os";

import path from "path";
import { defineConfig } from "vitest/config";

const VITEST_MAX_WORKERS = Math.min(16, Math.max(1, osCpus().length));

export default defineConfig({
  oxc: false,
  esbuild: {
    jsx: "automatic",
  },
  test: {
    environment:
      "./packages/sdk-browser/tests/fixtures/next-tracker-environment.ts",
    environmentOptions: {
      happyDOM: {
        url: "http://localhost:3000/",
      },
    },
    globals: true,
    pool: "threads",
    maxWorkers: VITEST_MAX_WORKERS,
    include: ["packages/{sdk-browser,web}/tests/**/*.test.ts"],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.cache/**",
      "**/.tmp/**",
      "**/e2e/**",
    ],
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "cloudflare:workers": path.resolve(
        __dirname,
        "./src/test/shims/cloudflare-workers.ts",
      ),
    },
    coverage: {
      provider: "v8",
      reportsDirectory: "coverage/tracker",
      include: [
        "packages/web/src/index.ts",
        "packages/sdk-browser/src/assemble.ts",
      ],
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "cloudflare:workers": path.resolve(
        __dirname,
        "./src/test/shims/cloudflare-workers.ts",
      ),
    },
  },
});
