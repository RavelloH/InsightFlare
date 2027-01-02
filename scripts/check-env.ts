// scripts/check-env.ts
// 检查环境变量设置是否正确，确保生产环境安全

import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { unstable_getVarsForDev, unstable_readConfig } from "wrangler";

import { createScriptLogger } from "./shared/logger";

const rlog = createScriptLogger();

export const MIN_SECRET_LENGTH = 32;
export const MIN_SECRET_ENTROPY = 3.5;

export interface LocalDevVarsOptions {
  configLabel?: string;
  configPath?: string;
  devVarsDir?: string;
  envName?: string;
}

export function sanitizeWranglerDiagnostic(
  error: unknown,
  configLabel?: string,
  actualConfigPath?: string,
): string {
  const rawMessage = error instanceof Error ? error.message : String(error);
  let sanitized = rawMessage
    .replace(
      /\b(but\s+got|got|received)\s+[\s\S]*?(?=\n\s*-\s|$)/gi,
      "$1 [REDACTED].",
    )
    .replace(/:\s*"[^"\r\n]*"/g, ": [REDACTED]")
    .trim();

  if (configLabel) {
    sanitized = sanitized.replace(
      /^Processing\s+.+?\s+configuration:/m,
      `Processing ${configLabel} configuration:`,
    );
    if (actualConfigPath && actualConfigPath !== configLabel) {
      sanitized = sanitized.split(actualConfigPath).join(configLabel);
    }
  }

  return sanitized;
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDotEnvLoadingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV?.trim().toLowerCase();
  if (raw === "false" || raw === "0") {
    return false;
  }
  return true;
}

function hasSelectedLocalEnvFile(
  configDir: string,
  envName?: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (envName && isExistingFile(path.join(configDir, `.dev.vars.${envName}`))) {
    return true;
  }
  if (isExistingFile(path.join(configDir, ".dev.vars"))) {
    return true;
  }
  if (!isDotEnvLoadingEnabled(env)) {
    return false;
  }
  const dotEnvCandidates = [".env", ".env.local"];
  if (envName) {
    dotEnvCandidates.push(`.env.${envName}`, `.env.${envName}.local`);
  }
  return dotEnvCandidates.some((candidate) =>
    isExistingFile(path.join(configDir, candidate)),
  );
}

interface DevVarResolution {
  bindingTypes: Record<string, string>;
  configuredKeys: Set<string>;
  hasSecretsConfig: boolean;
  values: Record<string, string>;
}

function loadDevVarResolution(options: LocalDevVarsOptions): DevVarResolution {
  const normalizedEnvName = options.envName?.trim() || undefined;
  const resolvedConfigPath = options.configPath
    ? path.resolve(options.configPath)
    : undefined;
  const resolvedDevVarsDir = options.devVarsDir
    ? path.resolve(options.devVarsDir)
    : resolvedConfigPath
      ? path.dirname(resolvedConfigPath)
      : undefined;

  if (!resolvedConfigPath && !resolvedDevVarsDir) {
    return {
      bindingTypes: {},
      configuredKeys: new Set(),
      hasSecretsConfig: false,
      values: {},
    };
  }

  const displayConfigPath = options.configLabel ?? resolvedConfigPath;
  let configVars: Parameters<typeof unstable_getVarsForDev>[2] = {};
  let configSecrets: Parameters<typeof unstable_getVarsForDev>[5];
  let effectiveConfigPath = options.devVarsDir
    ? path.join(
        resolvedDevVarsDir!,
        path.basename(resolvedConfigPath ?? "wrangler.toml"),
      )
    : (resolvedConfigPath ?? path.join(resolvedDevVarsDir!, "wrangler.toml"));
  let hasSecretsConfig = false;

  if (resolvedConfigPath && isExistingFile(resolvedConfigPath)) {
    let config: ReturnType<typeof unstable_readConfig>;
    try {
      config = unstable_readConfig({
        config: resolvedConfigPath,
        env: normalizedEnvName,
      });
    } catch (error: unknown) {
      throw new Error(
        sanitizeWranglerDiagnostic(
          error,
          displayConfigPath,
          resolvedConfigPath,
        ),
      );
    }
    configVars = config.vars;
    configSecrets = config.secrets;
    if (!options.devVarsDir) {
      effectiveConfigPath = config.userConfigPath ?? resolvedConfigPath;
    }
    hasSecretsConfig = Boolean(config.secrets);
  }

  let bindings: ReturnType<typeof unstable_getVarsForDev>;
  try {
    bindings = unstable_getVarsForDev(
      effectiveConfigPath,
      undefined,
      configVars,
      normalizedEnvName,
      true,
      configSecrets,
    );
  } catch (error: unknown) {
    throw new Error(
      sanitizeWranglerDiagnostic(error, displayConfigPath, resolvedConfigPath),
    );
  }

  const bindingTypes: Record<string, string> = {};
  const configuredKeys = new Set<string>();
  const values: Record<string, string> = {};
  for (const [key, binding] of Object.entries(bindings)) {
    configuredKeys.add(key);
    bindingTypes[key] = binding.type;
    if (
      (binding.type === "plain_text" || binding.type === "secret_text") &&
      binding.value.length > 0
    ) {
      values[key] = binding.value;
    }
  }

  return {
    bindingTypes,
    configuredKeys,
    hasSecretsConfig,
    values,
  };
}

// 使用 Wrangler 自身的本地变量解析逻辑（不修改 process.env）
export function loadDevVars(
  options: LocalDevVarsOptions,
): Record<string, string> {
  return loadDevVarResolution(options).values;
}

interface ResolvedCheckEnv {
  bindingTypes: Record<string, string>;
  env: NodeJS.ProcessEnv;
}

function resolveCheckEnvDetails(
  options?: LocalDevVarsOptions,
  baseEnv: NodeJS.ProcessEnv = process.env,
): ResolvedCheckEnv {
  const copyBaseEnv = (): NodeJS.ProcessEnv => {
    const copy: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(baseEnv)) {
      if (value !== undefined && value !== "") {
        copy[key] = value;
      }
    }
    return copy;
  };

  if (!options?.configPath && !options?.devVarsDir) {
    return {
      bindingTypes: {},
      env: copyBaseEnv(),
    };
  }

  const normalizedEnvName = options.envName?.trim() || undefined;
  const configDir = options.devVarsDir
    ? path.resolve(options.devVarsDir)
    : path.dirname(path.resolve(options.configPath!));

  const resolution = loadDevVarResolution({
    configLabel: options.configLabel,
    configPath: options.configPath,
    devVarsDir: options.devVarsDir,
    envName: normalizedEnvName,
  });

  if (
    resolution.hasSecretsConfig ||
    hasSelectedLocalEnvFile(configDir, normalizedEnvName, baseEnv)
  ) {
    return {
      bindingTypes: resolution.bindingTypes,
      env: resolution.values,
    };
  }

  const resolved: NodeJS.ProcessEnv = { ...resolution.values };
  for (const [key, value] of Object.entries(copyBaseEnv())) {
    if (!resolution.configuredKeys.has(key)) {
      resolved[key] = value;
    }
  }
  return {
    bindingTypes: resolution.bindingTypes,
    env: resolved,
  };
}

// 解析检查用环境变量副本（不修改 process.env）：
// - 未传入 configPath/devVarsDir（例如 cf 目标）：仅使用 baseEnv（process.env）
// - 传入 configPath/devVarsDir 且命中本地 .dev.vars* / .env* 或配置了 [secrets]：
//   严格使用 Wrangler 解析结果，不合并基础 .dev.vars，也不从 shell 环境变量回填缺失绑定
// - 传入 configPath/devVarsDir 且不存在本地 .dev.vars* / .env* 且未配置 [secrets]：
//   仅对 Wrangler 中缺失的绑定保留 baseEnv（process.env）兼容回退，绝不覆盖显式配置的值（含无效或空值）
export function resolveCheckEnv(
  options?: LocalDevVarsOptions,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return resolveCheckEnvDetails(options, baseEnv).env;
}

// 计算香农熵
export function calculateShannonEntropy(str: string): number {
  if (str.length === 0) return 0;
  const len = str.length;
  const frequencies = new Map<string, number>();
  for (const char of str) {
    frequencies.set(char, (frequencies.get(char) || 0) + 1);
  }
  let entropy = 0;
  for (const count of frequencies.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

// 生成强随机密钥
function generateStrongSecret(): string {
  return Buffer.from(randomBytes(32)).toString("hex");
}

// 密钥验证器
export function validateSecret(
  value: string,
  minLength: number = MIN_SECRET_LENGTH,
): string | null {
  if (value.length < minLength) {
    return `Should be at least ${minLength} characters long for security`;
  }
  const entropy = calculateShannonEntropy(value);
  if (entropy < MIN_SECRET_ENTROPY) {
    return `Entropy is too low (${entropy.toFixed(2)}). Please use a more random secret (aim for > ${MIN_SECRET_ENTROPY}).`;
  }
  return null;
}

// 检查是否有可用的 secret 来源
export function hasUsableSecretSource(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  // 检查 MAIN_SECRET 或 DAILY_SALT_SECRET（root secret）
  for (const key of ["MAIN_SECRET", "DAILY_SALT_SECRET"] as const) {
    const value = env[key];
    if (value && validateSecret(value) === null) return true;
  }

  return false;
}

// 必需的环境变量配置
const REQUIRED_ENV_VARS: Array<{
  name: string;
  description: string;
  validator: (value: string) => string | null;
  optional?: boolean;
}> = [
  {
    name: "MAIN_SECRET",
    description:
      "Root secret for deriving session keys, API key hashes, and visitor salts (or use DAILY_SALT_SECRET)",
    validator: (value: string) => validateSecret(value),
    optional: true, // 可选，因为可以回退到 DAILY_SALT_SECRET
  },
  {
    name: "DAILY_SALT_SECRET",
    description: "Alternative root secret (used if MAIN_SECRET not set)",
    validator: (value: string) => validateSecret(value),
    optional: true, // 可选，与 MAIN_SECRET 互为回退
  },
];

// 可选但推荐的环境变量
const RECOMMENDED_ENV_VARS = [
  {
    name: "BOOTSTRAP_ADMIN_PASSWORD",
    description: "Password for the default admin account",
    validator: (value: string) => {
      if (value.length < 12) {
        return "Should be at least 12 characters long";
      }
      return null;
    },
  },
];

// 检查是否为生产环境
function isProduction(): boolean {
  return (
    process.env.NODE_ENV === "production" ||
    process.env.CF_PAGES === "1" ||
    process.env.CI === "true"
  );
}

// 检查是否为 Demo 模式
function isDemoMode(): boolean {
  return process.env.DEMO_MODE === "1";
}

// 导出的环境检查函数
export async function checkEnvironmentVariables(options?: {
  configLabel?: string;
  configPath?: string;
  devVarsDir?: string;
  envName?: string;
  runtimeSecretsAvailable?: boolean;
  strict?: boolean;
}): Promise<void> {
  const strict = options?.strict ?? isProduction();
  const runtimeSecretsAvailable = options?.runtimeSecretsAvailable ?? true;
  let hasErrors = false;
  let hasWarnings = false;

  // Demo 模式跳过检查
  if (isDemoMode()) {
    rlog.info("> Demo mode detected, skipping environment checks");
    return;
  }

  const { bindingTypes, env: effectiveEnv } = resolveCheckEnvDetails({
    configLabel: options?.configLabel,
    configPath: options?.configPath,
    devVarsDir: options?.devVarsDir,
    envName: options?.envName,
  });

  rlog.info("> Checking environment variables...");

  // 检查可选的 root secret（MAIN_SECRET 或 DAILY_SALT_SECRET）
  for (const envVar of REQUIRED_ENV_VARS) {
    const bindingType = bindingTypes[envVar.name];
    if (
      bindingType !== undefined &&
      bindingType !== "plain_text" &&
      bindingType !== "secret_text"
    ) {
      rlog.error(
        `  ✗ ${envVar.name} is invalid: expected a text binding (plain_text or secret_text), got ${bindingType}`,
      );
      hasErrors = true;
      continue;
    }

    const value = effectiveEnv[envVar.name];

    if (!value) {
      rlog.info(`  ○ ${envVar.name} is not set (optional)`);
    } else {
      const validationError = envVar.validator(value);
      if (validationError) {
        rlog.error(`  ✗ ${envVar.name} is invalid: ${validationError}`);
        hasErrors = true;
      } else {
        rlog.success(`  ✓ ${envVar.name} is set and valid`);
      }
    }
  }

  // 检查是否有至少一个可用的 secret 来源
  // 与 src/lib/secrets.ts 中的回退逻辑一致
  if (!hasUsableSecretSource(effectiveEnv)) {
    if (!runtimeSecretsAvailable) {
      if (!hasErrors) {
        rlog.info(
          "  ○ Runtime secrets are not available during Cloudflare build; they will be checked at runtime.",
        );
      }
    } else if (strict) {
      rlog.error("");
      rlog.error("  ✗ No usable secret found!");
      rlog.error("    At least one of the following must be set:");
      rlog.error("    - MAIN_SECRET (recommended)");
      rlog.error("    - DAILY_SALT_SECRET");
      rlog.error("");
      const generated = generateStrongSecret();
      rlog.info(`    Suggested MAIN_SECRET: ${generated}`);
      hasErrors = true;
    } else {
      rlog.warn("  ⚠ No secret configured, using insecure defaults (dev only)");
      hasWarnings = true;
    }
  }

  // 检查推荐的环境变量
  for (const envVar of RECOMMENDED_ENV_VARS) {
    const bindingType = bindingTypes[envVar.name];
    if (
      bindingType !== undefined &&
      bindingType !== "plain_text" &&
      bindingType !== "secret_text"
    ) {
      rlog.warn(
        `  ⚠ ${envVar.name}: expected a text binding (plain_text or secret_text), got ${bindingType}`,
      );
      hasWarnings = true;
      continue;
    }

    const value = effectiveEnv[envVar.name];

    if (!value) {
      if (!runtimeSecretsAvailable) {
        rlog.info(
          `  ○ ${envVar.name} is not available during Cloudflare build (runtime secret)`,
        );
        continue;
      }
      rlog.warn(`  ⚠ ${envVar.name} is not set (recommended)`);
      rlog.warn(`    ${envVar.description}`);
      hasWarnings = true;
    } else {
      const validationError = envVar.validator(value);
      if (validationError) {
        rlog.warn(`  ⚠ ${envVar.name}: ${validationError}`);
        hasWarnings = true;
      } else {
        rlog.success(`  ✓ ${envVar.name} is set and valid`);
      }
    }
  }

  // 总结检查结果
  if (hasErrors) {
    rlog.error("");
    rlog.error("✗ Environment variables check FAILED!");
    rlog.error("  Production deployments require at least one secret source.");
    rlog.error("  This prevents session forgery and API key compromise.");
    rlog.error("");
    throw new Error("Required environment variables are missing or invalid.");
  }

  if (hasWarnings) {
    rlog.warn("");
    rlog.warn("  Environment variables check completed with warnings.");
    rlog.warn("  Consider setting recommended variables for better security.");
  } else {
    rlog.success("✓ Environment variables check passed");
  }
}
