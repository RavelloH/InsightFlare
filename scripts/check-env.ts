// scripts/check-env.ts
// 检查环境变量设置是否正确，确保生产环境安全

import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { createScriptLogger } from "./shared/logger";

const rlog = createScriptLogger();

export const MIN_SECRET_LENGTH = 32;
export const MIN_SECRET_ENTROPY = 3.5;

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseDoubleQuotedValue(raw: string): string {
  let result = "";
  for (let i = 1; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\\") {
      const next = raw[i + 1];
      if (next === undefined) {
        result += "\\";
        break;
      }
      if (next === "n") result += "\n";
      else if (next === "r") result += "\r";
      else if (next === "t") result += "\t";
      else if (next === '"' || next === "\\") result += next;
      else result += `\\${next}`;
      i += 1;
      continue;
    }
    if (ch === '"') {
      return result;
    }
    result += ch;
  }
  return result;
}

function parseSingleQuotedValue(raw: string): string {
  const endQuote = raw.indexOf("'", 1);
  if (endQuote === -1) {
    return raw.slice(1);
  }
  return raw.slice(1, endQuote);
}

// 解析 .dev.vars 文件内容（纯函数，不修改 process.env）
export function parseDevVars(content: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  const normalizedContent = content.startsWith("\uFEFF")
    ? content.slice(1)
    : content;

  for (const line of normalizedContent.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const withoutExport = trimmed.startsWith("export ")
      ? trimmed.slice("export ".length).trimStart()
      : trimmed;
    const eqIndex = withoutExport.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }

    const key = withoutExport.slice(0, eqIndex).trim();
    if (!ENV_KEY_PATTERN.test(key)) {
      continue;
    }

    const rawValue = withoutExport.slice(eqIndex + 1).trim();
    let value: string;
    if (rawValue.startsWith('"')) {
      value = parseDoubleQuotedValue(rawValue);
    } else if (rawValue.startsWith("'")) {
      value = parseSingleQuotedValue(rawValue);
    } else {
      value = rawValue.replace(/\s+#.*$/, "").trim();
    }

    if (value.length === 0) {
      continue;
    }

    parsed[key] = value;
  }

  return parsed;
}

function readDevVarsFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) {
    return {};
  }
  if (!fs.statSync(filePath).isFile()) {
    return {};
  }
  return parseDevVars(fs.readFileSync(filePath, "utf8"));
}

// 按 Wrangler 约定加载 .dev.vars 和 .dev.vars.<env>（不修改 process.env）
export function loadDevVars(
  devVarsDir: string,
  envName?: string,
): Record<string, string> {
  const baseVars = readDevVarsFile(path.join(devVarsDir, ".dev.vars"));
  const normalizedEnvName = envName?.trim();
  if (!normalizedEnvName) {
    return baseVars;
  }
  const envVars = readDevVarsFile(
    path.join(devVarsDir, `.dev.vars.${normalizedEnvName}`),
  );
  return {
    ...baseVars,
    ...envVars,
  };
}

// 合并环境变量副本，优先级：process.env > .dev.vars.<env> > .dev.vars
export function resolveCheckEnv(
  options?: {
    devVarsDir?: string;
    envName?: string;
  },
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {};

  if (options?.devVarsDir) {
    Object.assign(merged, loadDevVars(options.devVarsDir, options.envName));
  }

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && value !== "") {
      merged[key] = value;
    }
  }

  return merged;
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

  const effectiveEnv = resolveCheckEnv({
    devVarsDir: options?.devVarsDir,
    envName: options?.envName,
  });

  rlog.info("> Checking environment variables...");

  // 检查可选的 root secret（MAIN_SECRET 或 DAILY_SALT_SECRET）
  for (const envVar of REQUIRED_ENV_VARS) {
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
