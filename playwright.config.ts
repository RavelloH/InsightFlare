import path from "node:path";

import { defineConfig, devices } from "@playwright/test";

const baseURL = process.env.INSIGHTFLARE_E2E_BASE_URL;
const reportsDirectory =
  process.env.INSIGHTFLARE_E2E_REPORTS || "playwright-report";

if (!baseURL) {
  throw new Error(
    "INSIGHTFLARE_E2E_BASE_URL is required. Start E2E through scripts/e2e.ts.",
  );
}

export default defineConfig({
  testDir: "./e2e",
  // Reference images are private test artifacts, not public source files.
  // Supply an approved reference directory for the current host platform.
  snapshotPathTemplate: process.env.INSIGHTFLARE_E2E_SNAPSHOT_DIR
    ? path.resolve(
        process.env.INSIGHTFLARE_E2E_SNAPSHOT_DIR,
        "{platform}",
        "{testFileName}-snapshots",
        "{arg}{ext}",
      )
    : "{testDir}/{testFileName}-snapshots/{arg}{ext}",
  // Only an explicit --update-snapshots run may generate reference images.
  updateSnapshots: "none",
  outputDir: process.env.INSIGHTFLARE_E2E_ARTIFACTS || "test-results",
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  // The ordered scenario graph mutates a shared isolated database. A
  // retry must restart the whole E2E command with a fresh environment,
  // not replay the same graph against already-created accounts and data.
  retries: 0,
  reporter: [
    ["line"],
    [
      "html",
      { open: "never", outputFolder: path.join(reportsDirectory, "html") },
    ],
    ["junit", { outputFile: path.join(reportsDirectory, "junit.xml") }],
  ],
  timeout: 30_000,
  workers: 1,
  use: {
    baseURL,
    locale: "zh-CN",
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    video: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
