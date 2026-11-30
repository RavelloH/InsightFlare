import { execFileSync } from "node:child_process";
import path from "node:path";

import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { parse } from "yaml";

import productUiPackage from "./packages/product-ui/package.json" with { type: "json" };
import uiPackage from "./packages/ui/package.json" with { type: "json" };
import { generateFlagAssets } from "./scripts/generate-flag-assets";
import { generateStaticHeaders } from "./scripts/generate-static-headers";
import { generateTechnologyIconAssets } from "./scripts/generate-technology-icon-assets";
import { regenerateAppMessages } from "./scripts/i18n-check/prune";
import packageJson from "./package.json" with { type: "json" };

// The application can tree-shake the original modules instead of consuming
// esbuild's pre-bundled package chunks, which mix gallery fixtures with UI.
// Restrict this to workspace exports; published package entrypoints are unchanged.
function workspaceUiAliases() {
  return [uiPackage, productUiPackage].flatMap((pkg) =>
    Object.entries(pkg.exports).flatMap(([subpath, entry]) => {
      // Styles must follow the same workspace as component source, including
      // worktrees that reuse another checkout's dependency directory.
      const source =
        typeof entry === "string" && subpath.endsWith(".css")
          ? entry
          : typeof entry === "object" && "development" in entry
            ? entry.development
            : undefined;
      if (!source) return [];
      const specifier = pkg.name + subpath.slice(1);
      return [
        {
          find: new RegExp(
            "^" + specifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$",
          ),
          replacement: path.resolve(
            import.meta.dirname,
            "packages",
            pkg.name.split("/")[1]!,
            source,
          ),
        },
      ];
    }),
  );
}

// Vite watches the project root. Keep generated state, reports, and repository
// metadata out of chokidar so Cloudflare/TanStack SSR restarts do not traverse
// large local databases and historical test output.
const DEV_WATCH_IGNORED = [
  "**/node_modules/**",
  "**/.git/**",
  "**/.wrangler/**",
  "**/.wrangler-xdg/**",
  "**/.pnpm-store/**",
  "**/.cache/**",
  "**/.tanstack/**",
  "**/.tmp/**",
  "**/tmp/**",
  "**/coverage/**",
  "**/coverage-resource/**",
  "**/logs/**",
  "**/test-results/**",
  "**/playwright-report/**",
  "**/dist/**",
  "**/plan/**",
  "**/.agents/**",
  "**/.claude/**",
  "**/.github/**",
  "**/.husky/**",
  "**/.vscode/**",
  "**/changelog/**",
  "**/docs/**",
  "**/migrations/**",
];

function resolveCommitSha(): string {
  const configured = process.env.COMMIT_SHA?.trim();
  if (configured) return configured;

  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: import.meta.dirname,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

function ssrMapStubs() {
  const stubPath = path.resolve(
    import.meta.dirname,
    "./src/lib/ssr-map-stubs.tsx",
  );
  const maplibreWorkerSetupPath = path
    .resolve(import.meta.dirname, "./src/lib/dashboard/maplibre-worker")
    .replaceAll("\\", "/");
  const stubs = new Set([
    "react-map-gl/maplibre",
    "@deck.gl/layers",
    "@deck.gl/mapbox",
    "@/lib/dashboard/maplibre-worker",
  ]);

  return {
    name: "insightflare:ssr-map-stubs",
    enforce: "pre" as const,
    resolveId(
      source: string,
      _importer: string | undefined,
      options: { ssr?: boolean },
    ) {
      const normalizedSource = source.replaceAll("\\", "/");
      if (
        options.ssr &&
        (stubs.has(source) ||
          normalizedSource === maplibreWorkerSetupPath ||
          normalizedSource === `${maplibreWorkerSetupPath}.ts`)
      ) {
        return stubPath;
      }
      return null;
    },
  };
}

export default defineConfig(async ({ mode }) => {
  await regenerateAppMessages();
  const publicDir = path.resolve(import.meta.dirname, "public");
  const flagAssets = await generateFlagAssets(publicDir);
  await generateTechnologyIconAssets(publicDir);
  await generateStaticHeaders(publicDir);
  const env = loadEnv(mode, process.cwd(), "");
  const isE2E = process.env.INSIGHTFLARE_E2E === "1";
  const e2eGithubApiBase = process.env.INSIGHTFLARE_E2E_GITHUB_API_BASE;
  if (isE2E && !e2eGithubApiBase) {
    throw new Error("INSIGHTFLARE_E2E_GITHUB_API_BASE is required for E2E.");
  }
  const demoMode =
    !isE2E &&
    (mode === "demo" || (process.env.DEMO_MODE ?? env.DEMO_MODE) === "1")
      ? "1"
      : "0";
  const configPath =
    process.env.CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH ||
    (demoMode === "1"
      ? "./wrangler.demo.toml"
      : mode === "local" || mode === "development"
        ? "./wrangler.dev.toml"
        : "./wrangler.toml");
  const persistencePath = process.env.INSIGHTFLARE_LOCAL_PERSISTENCE_PATH;
  const persistState = persistencePath
    ? { path: persistencePath }
    : demoMode === "1"
      ? false
      : true;
  const port = Number(process.env.INSIGHTFLARE_PORT || "3000");

  return {
    define: {
      "import.meta.env.VITE_FLAG_ASSETS": JSON.stringify(
        JSON.stringify(flagAssets),
      ),
      "import.meta.env.VITE_APP_VERSION": JSON.stringify(packageJson.version),
      "import.meta.env.VITE_COMMIT_SHA": JSON.stringify(resolveCommitSha()),
      "import.meta.env.VITE_DEMO_MODE": JSON.stringify(demoMode),
      "import.meta.env.VITE_REALTIME_OBSERVATION_MODE": JSON.stringify(
        demoMode !== "1" &&
          (process.env.VITE_REALTIME_OBSERVATION_MODE ??
            env.VITE_REALTIME_OBSERVATION_MODE) === "1"
          ? "1"
          : "0",
      ),
      "import.meta.env.VITE_GITHUB_API_BASE": JSON.stringify(
        e2eGithubApiBase || "https://api.github.com",
      ),
      "import.meta.env.VITE_GITHUB_RELEASES_RAW_BASE": JSON.stringify(
        e2eGithubApiBase ||
          env.VITE_GITHUB_RELEASES_RAW_BASE ||
          "https://raw.githubusercontent.com/RavelloH/InsightFlare/main",
      ),
      "import.meta.env.VITE_INSIGHTFLARE_ANALYTICS_ENGINE_DISABLED":
        JSON.stringify("0"),
    },
    resolve: {
      alias: [
        { find: "@", replacement: path.resolve(import.meta.dirname, "./src") },
        ...workspaceUiAliases(),
      ],
    },
    plugins: [
      {
        name: "insightflare:technology-icon-assets",
        enforce: "pre" as const,
        resolveId(source: string) {
          const match =
            /^([.][.]\/assets\/)(browser|os)\/([a-z0-9-]+)[.]svg[?]url&no-inline$/.exec(
              source,
            );
          if (match)
            return "\0technology-icon:" + match[2] + "/" + match[3] + ".svg";
        },
        load(id: string) {
          if (id.startsWith("\0technology-icon:"))
            return (
              "export default " +
              JSON.stringify("/images/" + id.slice("\0technology-icon:".length))
            );
        },
      },
      {
        name: "yaml-as-json",
        transform(code: string, id: string) {
          if (!/\.ya?ml$/.test(id)) return null;
          return {
            code: `export default ${JSON.stringify(parse(code))};`,
            map: null,
          };
        },
      },
      ssrMapStubs(),
      cloudflare({
        configPath,
        persistState,
        viteEnvironment: { name: "ssr" },
      }),
      tanstackStart(),
      react(),
      tailwindcss(),
    ],
    server: {
      host: process.env.INSIGHTFLARE_HOST || "127.0.0.1",
      hmr: isE2E ? false : undefined,
      port: Number.isInteger(port) && port > 0 ? port : 3000,
      strictPort: true,
      watch: {
        ignored: DEV_WATCH_IGNORED,
      },
    },
  };
});
