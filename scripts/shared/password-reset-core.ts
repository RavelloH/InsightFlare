import { randomBytes } from "node:crypto";

import { argon2id } from "@noble/hashes/argon2.js";

interface PasswordResetTarget {
  user: string;
  database: string;
}

export type ResetPasswordOptions = PasswordResetTarget &
  (
    | { cli: "wrangler"; config: string; env?: string }
    | { cli: "cf"; profile?: string }
  );

export interface PasswordResetUser {
  id: string;
  username: string;
  email: string;
  system_role: string;
  password_hash: string | null;
}

export const PASSWORD_RESET_HELP = [
  "Reset an InsightFlare user's password using Wrangler or cf and remote D1.",
  "",
  "Usage:",
  "  pnpm run ops:admin:reset-password -- --user admin [--env name]",
  "  pnpm run ops:admin:reset-password -- --user admin --cli cf --database <D1_UUID>",
  "",
  "Options:",
  "  --user      Existing username (required)",
  "  --cli       wrangler (default) or cf",
  "  --env       Wrangler environment (Wrangler only)",
  "  --config    Wrangler config path (default: wrangler.toml; Wrangler only)",
  "  --database  Wrangler binding/name (default: DB) or required cf D1 UUID",
  "  --profile   cf auth profile (cf only; otherwise uses cf default account)",
  "  --help      Show this help",
  "",
  "Requires an interactive terminal and authenticated CLI access to remote D1.",
  "Updating the selected user's password hash immediately invalidates existing dashboard sessions for that user; other users' sessions are unaffected.",
].join("\n");

export const PASSWORD_RESET_PRE_CONFIRMATION_NOTICE =
  "Warning: Existing dashboard sessions for this user will be revoked immediately; other users' sessions are unaffected.";

export const PASSWORD_RESET_POST_RESET_NOTICE =
  "Prior session tokens for this user are now invalid; the user must sign in again.";

function requiredOption(name: string, value: string | undefined): string {
  if (!value || !value.trim()) {
    throw new Error("Missing value for --" + name);
  }
  return value;
}

export function parseResetPasswordOptions(
  argv: readonly string[],
): ResetPasswordOptions {
  const options = new Map<string, string>();
  const allowed = new Set([
    "user",
    "database",
    "config",
    "env",
    "cli",
    "profile",
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      throw new Error("Unexpected argument: " + arg);
    }
    const separator = arg.indexOf("=");
    const name = separator === -1 ? arg.slice(2) : arg.slice(2, separator);
    if (!allowed.has(name) || options.has(name)) {
      throw new Error("Unknown or duplicated option: --" + name);
    }
    const value = requiredOption(
      name,
      separator === -1 ? argv[++index] : arg.slice(separator + 1),
    );
    if (value.startsWith("--")) {
      throw new Error("Missing value for --" + name);
    }
    options.set(name, value);
  }

  const user = requiredOption("user", options.get("user")).trim();
  // Match existing account creation rules; never accept arbitrary SQL input.
  if (!/^[a-z0-9._@-]{3,80}$/i.test(user)) {
    throw new Error("Invalid username (3-80 letters, digits, . _ @ -).");
  }
  const cli = options.get("cli") ?? "wrangler";
  if (cli !== "wrangler" && cli !== "cf") {
    throw new Error("Invalid --cli; choose wrangler or cf.");
  }
  if (cli === "cf") {
    if (options.has("config") || options.has("env")) {
      throw new Error(
        "--config and --env are Wrangler-only; cf uses --profile.",
      );
    }
    const database = requiredOption("database", options.get("database"));
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(database)) {
      throw new Error("cf requires a D1 database UUID, not a binding or name.");
    }
    const profile = options.get("profile");
    if (profile && !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(profile)) {
      throw new Error("Invalid cf auth profile name.");
    }
    return { cli, user, database, ...(profile ? { profile } : {}) };
  }
  if (options.has("profile")) {
    throw new Error("--profile is only supported with --cli cf.");
  }
  const database = options.get("database") ?? "DB";
  if (!/^[a-zA-Z0-9_-]+$/.test(database)) {
    throw new Error("Invalid D1 binding or database name.");
  }
  const config = options.get("config") ?? "wrangler.toml";
  const env = options.get("env");
  if (env && !/^[a-zA-Z0-9_-]+$/.test(env)) {
    throw new Error("Invalid Wrangler environment name.");
  }
  return { cli, user, database, config, ...(env ? { env } : {}) };
}

function sqlLiteral(value: string): string {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) {
      throw new Error("Invalid control character in SQL value.");
    }
  }
  return "'" + value.replace(/'/g, "''") + "'";
}

export function lookupUserSql(username: string): string {
  return (
    "SELECT id, username, email, system_role, password_hash " +
    "FROM users WHERE lower(username) = lower(" +
    sqlLiteral(username) +
    ") LIMIT 2;"
  );
}

export function verifyUserSql(userId: string): string {
  return (
    "SELECT password_hash FROM users WHERE id = " +
    sqlLiteral(userId) +
    " LIMIT 1;"
  );
}

export function resetUserSql(
  userId: string,
  previousHash: string | null,
  newHash: string,
): string {
  const previousCondition =
    previousHash === null
      ? "password_hash IS NULL"
      : "password_hash = " + sqlLiteral(previousHash);
  return (
    "UPDATE users SET password_hash = " +
    sqlLiteral(newHash) +
    ", updated_at = unixepoch() WHERE id = " +
    sqlLiteral(userId) +
    " AND " +
    previousCondition +
    ";"
  );
}

export function parseD1Rows<T extends object>(
  stdout: string,
  cli: ResetPasswordOptions["cli"] = "wrangler",
): T[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim()) as unknown;
  } catch {
    throw new Error(cli + " did not return valid JSON.");
  }
  const statements = Array.isArray(parsed) ? parsed : [parsed];
  if (statements.length !== 1) {
    throw new Error("Unexpected number of " + cli + " statement results.");
  }
  const statement = statements[0];
  if (
    !statement ||
    typeof statement !== "object" ||
    !("results" in statement) ||
    !Array.isArray(statement.results) ||
    ("success" in statement && statement.success !== true)
  ) {
    throw new Error(cli + " reported an invalid or unsuccessful D1 result.");
  }
  return statement.results as T[];
}

export function hashResetPassword(password: string): string {
  if (password.length < 8 || password.length > 1024) {
    throw new Error("Password must contain 8-1024 characters.");
  }
  const salt = randomBytes(16);
  const hash = argon2id(new TextEncoder().encode(password), salt, {
    m: 4096,
    t: 1,
    p: 1,
    version: 19,
    dkLen: 32,
  });
  return (
    "argon2id$v=19$m=4096,t=1,p=1$" +
    Buffer.from(salt).toString("base64url") +
    "$" +
    Buffer.from(hash).toString("base64url")
  );
}
