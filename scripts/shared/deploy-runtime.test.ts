import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadEnv } from "vite";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import {
  createRuntime,
  parseCommonOptions,
  resolveD1CreateName,
  resolveD1DatabaseTarget,
  resolveViteBuildMode,
} from "./deploy-runtime";

const envDir = mkdtempSync(join(tmpdir(), "insightflare-build-mode-"));
afterAll(() => rmSync(envDir, { recursive: true, force: true }));
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Vite build mode", () => {
  it.each([
    ["cf", "production"],
    ["demo", "demo"],
    ["local", "development"],
  ] as const)("maps %s to the supported %s mode", (target, expectedMode) => {
    const mode = resolveViteBuildMode(target);
    expect(mode).toBe(expectedMode);
    expect(() =>
      loadEnv(mode, envDir, "INSIGHTFLARE_MODE_TEST_"),
    ).not.toThrow();
  });
});

describe("parseCommonOptions", () => {
  it("keeps database undefined unless explicitly passed on the CLI", () => {
    vi.stubEnv("INSIGHTFLARE_D1_DATABASE", "env-db");
    vi.stubEnv("INSIGHTFLARE_D1_DATABASE_NAME", "env-db-name");
    vi.stubEnv("INSIGHTFLARE_WRANGLER_CONFIG", undefined);
    vi.stubEnv("INSIGHTFLARE_ENV", undefined);

    const options = parseCommonOptions(["--target", "local"]);
    expect(options.database).toBeUndefined();
    expect(options.config).toBe("wrangler.toml");
    expect(options.target).toBe("local");
  });

  it("captures explicit --database CLI overrides", () => {
    expect(
      parseCommonOptions(["--target", "cf", "--database", "DB"]).database,
    ).toBe("DB");
    expect(
      parseCommonOptions(["--target", "cf", "--database=custom-db"]).database,
    ).toBe("custom-db");
  });
});

describe("D1 target resolution", () => {
  it("resolves default, custom, env-scoped, missing database_name, and explicit targets", () => {
    const dir = mkdtempSync(join(tmpdir(), "insightflare-d1-resolve-"));
    try {
      const configPath = join(dir, "wrangler.toml");
      writeFileSync(
        configPath,
        [
          'name = "insightflare"',
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "my-custom-prod-db"',
          'database_id = "01234567-89ab-cdef-0123-456789abcdef"',
          "",
          "[env.staging]",
          'name = "insightflare-staging"',
          "[[env.staging.d1_databases]]",
          'binding = "DB"',
          'database_name = "staging-analytics-db"',
          'database_id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"',
          "",
          "[env.nameless]",
          'name = "insightflare-nameless"',
          "[[env.nameless.d1_databases]]",
          'binding = "DB"',
          'database_id = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"',
        ].join("\n"),
      );

      expect(resolveD1DatabaseTarget(configPath)).toBe("my-custom-prod-db");
      expect(resolveD1DatabaseTarget(configPath, "staging")).toBe(
        "staging-analytics-db",
      );
      expect(resolveD1DatabaseTarget(configPath, "nameless")).toBe("DB");
      expect(resolveD1DatabaseTarget(configPath, undefined, "DB")).toBe("DB");
      expect(() => resolveD1DatabaseTarget(configPath, "missing")).toThrow(
        /missing/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects ambiguous DB alias collisions in Wrangler config", () => {
    const dir = mkdtempSync(join(tmpdir(), "insightflare-d1-collision-"));
    try {
      const configPath = join(dir, "wrangler.toml");
      writeFileSync(
        configPath,
        [
          'name = "insightflare"',
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "primary-db"',
          "[[d1_databases]]",
          'binding = "OTHER"',
          'database_name = "DB"',
        ].join("\n"),
      );

      expect(() => resolveD1DatabaseTarget(configPath)).toThrow(/unique/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves D1 create name with explicit, config, env override, and default fallbacks", () => {
    const dir = mkdtempSync(join(tmpdir(), "insightflare-d1-create-"));
    try {
      const missingConfig = join(dir, "missing.toml");
      expect(
        resolveD1CreateName({
          configPath: missingConfig,
          env: {},
        }),
      ).toBe("insightflare");
      expect(
        resolveD1CreateName({
          configPath: missingConfig,
          env: { INSIGHTFLARE_D1_DATABASE_NAME: "from-env-db" },
        }),
      ).toBe("from-env-db");
      expect(
        resolveD1CreateName({
          configPath: missingConfig,
          env: {
            INSIGHTFLARE_D1_DATABASE_NAME: "global-db",
            INSIGHTFLARE_STAGING_D1_DATABASE_NAME: "staging-env-db",
          },
          envName: "staging",
        }),
      ).toBe("staging-env-db");

      const configPath = join(dir, "wrangler.toml");
      writeFileSync(
        configPath,
        [
          'name = "insightflare"',
          "[[d1_databases]]",
          'binding = "DB"',
          'database_name = "configured-db"',
        ].join("\n"),
      );
      expect(
        resolveD1CreateName({
          configPath,
          env: {},
        }),
      ).toBe("configured-db");
      expect(
        resolveD1CreateName({
          configPath,
          env: { INSIGHTFLARE_D1_DATABASE_NAME: "from-env-db" },
        }),
      ).toBe("from-env-db");
      expect(
        resolveD1CreateName({
          configPath,
          env: {},
          explicitDatabase: "explicit-db",
        }),
      ).toBe("explicit-db");
      expect(
        resolveD1CreateName({
          configPath,
          env: {},
          explicitDatabase: "explicit-db",
          explicitName: "explicit-name",
        }),
      ).toBe("explicit-name");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("execution environment guards and interactive stdio", () => {
  it("allows local Cloudflare execution for operator scripts and blocks target=local in Cloudflare CI", () => {
    for (const marker of [
      "CF_PAGES",
      "CF_BUILD_ID",
      "CF_BUILD_TOKEN",
      "CLOUDFLARE_BUILD_ID",
      "CLOUDFLARE_BUILD_TOKEN",
      "WORKERS_CI",
    ]) {
      vi.stubEnv(marker, undefined);
    }

    for (const script of [
      "ops",
      "db",
      "deploy",
      "publish",
      "build",
      "prebuild",
    ]) {
      const runtime = createRuntime(script, script);
      expect(() =>
        runtime.assertEnvironment(parseCommonOptions(["--target", "cf"])),
      ).not.toThrow();
    }

    const previewRuntime = createRuntime("preview", "Preview");
    expect(() =>
      previewRuntime.assertEnvironment(parseCommonOptions(["--target", "cf"])),
    ).toThrow(/Refusing to run preview:cf/);

    vi.stubEnv("WORKERS_CI", "1");
    const buildRuntime = createRuntime("build", "Build");
    expect(() =>
      buildRuntime.assertEnvironment(parseCommonOptions(["--target", "local"])),
    ).toThrow(/Refusing to run build:local/);
  });

  it("does not write child stdout or stderr to the log file in interactive mode", async () => {
    const runtime = createRuntime("ops", "Operations");
    const secretMarker = "SUPER_SECRET_INTERACTIVE_TOKEN_987654321";

    await runtime.runCommand(
      process.execPath,
      ["-e", `process.stdout.write(${JSON.stringify(secretMarker)})`],
      process.env,
      envDir,
      "node interactive-secret-check",
      { interactive: true },
    );
    expect(readFileSync(runtime.logFilePath, "utf8")).not.toContain(
      secretMarker,
    );

    const capturedMarker = "CAPTURED_NON_INTERACTIVE_OUTPUT";
    await runtime.runCommand(
      process.execPath,
      ["-e", `process.stdout.write(${JSON.stringify(capturedMarker)})`],
      process.env,
      envDir,
      "node piped-output-check",
    );
    expect(readFileSync(runtime.logFilePath, "utf8")).toContain(capturedMarker);
  });
});
