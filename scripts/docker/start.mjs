// The first process of the container: prepares the volume, then runs the
// database service and workerd, and restarts either of them if it stops.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { saveVolume } from "./backup.mjs";
import { writeConfig } from "./config.mjs";
import { migrate } from "./migrate.mjs";
import {
  completeRestore,
  DATABASE,
  lockVolume,
  removeUnfinished,
  secretFingerprint,
  stamp,
} from "./volume.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const env = { ...process.env };
const application = env.INSIGHTFLARE_APPLICATION_DIR || "/app/dist";
const migrations = env.INSIGHTFLARE_MIGRATIONS_DIR || "/app/migrations";
const workerd = env.INSIGHTFLARE_WORKERD || "/usr/local/bin/workerd";
const data = path.resolve(env.INSIGHTFLARE_DATA_DIR || "/data");
const port = Number(env.PORT || 8787);
const file = path.join(data, DATABASE);

const STOP_MS = 8_000;
const RESTARTS = 5;
const RESTART_WINDOW_MS = 60_000;

function prepareVolume() {
  try {
    mkdirSync(data, { recursive: true });
    accessSync(data, constants.R_OK | constants.W_OK);
  } catch {
    throw new Error(
      `Cannot write to ${data}. The container runs as user ${process.getuid?.()}; give that user the volume.`,
    );
  }
}

/**
 * Signs sessions, API keys and the daily visitor hash, and encrypts stored
 * credentials. A volume therefore belongs to one secret: using another one
 * would sign everybody out and break saved keys without saying why.
 */
function prepareSecrets() {
  const store = path.join(data, "secrets.json");
  const saved = existsSync(store)
    ? JSON.parse(readFileSync(store, "utf8"))
    : null;
  const given = env.MAIN_SECRET?.trim();
  if (given && given.length < 32)
    throw new Error("MAIN_SECRET needs at least 32 characters.");

  if (!saved && existsSync(file) && !given)
    throw new Error(
      "The volume has a database but no secret. Set MAIN_SECRET to the value it was used with.",
    );
  if (saved && given && saved.fingerprint !== secretFingerprint(given))
    throw new Error(
      "MAIN_SECRET is not the one this volume was used with. Remove the setting or set the old value.",
    );
  if (!saved) {
    const secret = given || randomBytes(32).toString("hex");
    const fresh = {
      fingerprint: secretFingerprint(secret),
      // A secret that the operator keeps is not copied to the volume.
      ...(given ? {} : { mainSecret: secret }),
    };
    writeFileSync(`${store}.new`, `${JSON.stringify(fresh)}\n`, {
      mode: 0o600,
      flush: true,
    });
    renameSync(`${store}.new`, store);
    env.MAIN_SECRET = secret;
    return;
  }
  if (!given) {
    if (!saved.mainSecret)
      throw new Error(
        "Set MAIN_SECRET to the value this volume was used with.",
      );
    env.MAIN_SECRET = saved.mainSecret;
  }
}

/** The application's own default password is public, so a server never uses it. */
function prepareFirstPassword(firstStart) {
  if (env.BOOTSTRAP_ADMIN_PASSWORD) return;
  const note = path.join(data, "first-password.txt");
  if (firstStart)
    writeFileSync(note, `${randomBytes(12).toString("base64url")}\n`, {
      mode: 0o600,
    });
  if (!existsSync(note)) {
    // Only read while there is no administrator; random so that it is unusable.
    env.BOOTSTRAP_ADMIN_PASSWORD = randomBytes(24).toString("base64url");
    return;
  }
  env.BOOTSTRAP_ADMIN_PASSWORD = readFileSync(note, "utf8").trim();
  if (firstStart)
    console.log(
      `[start] first sign-in: user "admin", password "${env.BOOTSTRAP_ADMIN_PASSWORD}". Change it after signing in.`,
    );
}

const children = new Map();
let stopping = false;

function launch(name, command, args, options = {}) {
  const child = spawn(command, args, {
    env,
    stdio: [
      "ignore",
      options.output ?? "inherit",
      "inherit",
      ...(options.extra ? [options.extra] : []),
    ],
  });
  children.set(name, child);
  return child;
}

function keepRunning(name, start) {
  const exits = [];
  const run = async () => {
    const child = await start();
    child.once("exit", (code, signal) => {
      children.delete(name);
      if (stopping) return;
      const now = Date.now();
      exits.push(now);
      while (exits[0] < now - RESTART_WINDOW_MS) exits.shift();
      console.error(`[start] ${name} stopped (${signal ?? code})`);
      if (exits.length > RESTARTS) {
        console.error(`[start] ${name} keeps stopping; giving up`);
        void stop(1);
        return;
      }
      setTimeout(() => void run().catch(fail), 200 * 2 ** (exits.length - 1));
    });
  };
  return run();
}

async function stopChild(name) {
  const child = children.get(name);
  if (!child) return;
  const ended = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), STOP_MS);
  await ended;
  clearTimeout(timer);
}

async function stop(code) {
  if (stopping) return;
  stopping = true;
  // workerd first: it still writes while open requests end.
  await stopChild("workerd");
  await stopChild("database");
  rmSync(run, { recursive: true, force: true });
  process.exit(code);
}

function fail(error) {
  console.error(`[start] ${error.message}`);
  void stop(1);
}

const run = env.INSIGHTFLARE_RUN_DIR || path.join(os.tmpdir(), "insightflare");
process.on("SIGTERM", () => void stop(0));
process.on("SIGINT", () => void stop(0));

try {
  const started = Date.now();
  rmSync(run, { recursive: true, force: true });
  mkdirSync(run, { recursive: true, mode: 0o700 });
  prepareVolume();
  // Held until this process ends.
  if (!lockVolume(data, 10_000))
    throw new Error(
      "The volume is in use by another container, a backup or a restore.",
    );
  if (completeRestore(data))
    console.log("[start] completed a restore that was interrupted");
  removeUnfinished(data);
  const firstStart = !existsSync(file);
  prepareSecrets();
  prepareFirstPassword(firstStart);
  const applied = await migrate({
    file,
    migrations,
    beforeUpgrade: async (name) => {
      const saved = await saveVolume({
        data,
        name: `before-${name}-${stamp()}`,
        locked: true,
      });
      console.log(
        `[start] saved the volume to ${saved.file} before the upgrade`,
      );
    },
  });
  if (applied > 0) console.log(`[start] applied ${applied} migrations`);
  const e2e = env.INSIGHTFLARE_E2E === "1";
  // There is nothing to write to. Without this, each visit would log a warning.
  if (!e2e) env.INSIGHTFLARE_ANALYTICS_ENGINE_DISABLED ??= "1";
  const config = writeConfig({
    application,
    data,
    run,
    port,
    env,
    e2e,
    extraNames: e2e
      ? Object.keys(env).filter((name) => name.startsWith("INSIGHTFLARE_E2E"))
      : [],
  });
  await keepRunning("database", async () => {
    const child = launch(
      "database",
      process.execPath,
      [
        path.join(here, "sqlite-service.mjs"),
        file,
        path.join(run, "sqlite.sock"),
      ],
      { extra: "ipc" },
    );
    await new Promise((resolve) => {
      child.once("message", resolve);
      child.once("exit", resolve);
    });
    return child;
  });
  let since = started;
  await keepRunning("workerd", async () => {
    const child = launch(
      "workerd",
      workerd,
      ["serve", "--experimental", "--import-path=/", "--control-fd=3", config],
      {
        extra: "pipe",
        // A record of every request; warnings and errors go to stderr.
        output: env.INSIGHTFLARE_LOGS === "1" ? "inherit" : "ignore",
      },
    );
    // workerd writes there once it accepts connections.
    child.stdio[3].once("data", () =>
      console.log(
        `[start] listening on port ${port} after ${Date.now() - since} ms`,
      ),
    );
    child.once("exit", () => (since = Date.now()));
    return child;
  });
} catch (error) {
  fail(error);
}
