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
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { saveVolume } from "./backup.mjs";
import { writeConfig } from "./config.mjs";
import { migrate } from "./migrate.mjs";
import { OBSERVABILITY, observabilityLevel } from "./observability-schema.mjs";
import {
  completeRestore,
  DATABASE,
  lockVolume,
  removeUnfinished,
  runDirectory,
  secretFingerprint,
  stamp,
} from "./volume.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
/** What the processes get: the settings, and what this one adds to them. */
const env = { ...process.env };
const application = process.env.INSIGHTFLARE_APPLICATION_DIR || "/app/dist";
const migrations = process.env.INSIGHTFLARE_MIGRATIONS_DIR || "/app/migrations";
const workerd = process.env.INSIGHTFLARE_WORKERD || "/usr/local/bin/workerd";
const data = path.resolve(process.env.INSIGHTFLARE_DATA_DIR || "/data");
const port = Number(process.env.PORT || 8787);
const run = runDirectory();
const file = path.join(data, DATABASE);

/** Of what can be done without: the pauses before it starts again. */
const OPTIONAL_PAUSES_MS = [1_000, 5_000, 30_000, 300_000];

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
  // The log may be kept and read elsewhere, so it does not say the password.
  if (firstStart)
    console.log(
      `[start] first sign-in: user "admin", password in ${note}. Change it after signing in.`,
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

/** Starts it again when it ends. Resolves once it is ready or has ended. */
function keepRunning(name, start, ready) {
  const exits = [];
  const launchAgain = async () => {
    if (stopping) return;
    const child = start();
    const settled = ready?.(child);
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
      setTimeout(
        () => void launchAgain().catch(fail),
        200 * 2 ** (exits.length - 1),
      );
    });
    await settled;
  };
  return launchAgain();
}

/**
 * Keeps the container going without it: unlike the other two, it may stop as
 * often as it likes.
 */
function keepTrying(name, start) {
  let failures = 0;
  const launchAgain = () => {
    if (stopping) return;
    const since = Date.now();
    const child = start();
    let ended = false;
    const again = (reason) => {
      if (ended) return;
      ended = true;
      children.delete(name);
      if (stopping) return;
      if (Date.now() - since > 600_000) failures = 0;
      const pause = OPTIONAL_PAUSES_MS[Math.min(failures, 3)];
      failures += 1;
      console.error(
        `[start] ${name} stopped (${reason}); again in ${pause / 1_000} s`,
      );
      setTimeout(launchAgain, pause);
    };
    child.once("error", (error) => again(error.message));
    child.once("exit", (code, signal) => again(signal ?? code));
  };
  launchAgain();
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
  await Promise.all([stopChild("database"), stopChild("observability")]);
  rmSync(run, { recursive: true, force: true });
  process.exit(code);
}

function fail(error) {
  console.error(`[start] ${error.message}`);
  void stop(1);
}

// Visitors' data, password hashes and the secret are nobody else's business,
// also where the volume is a directory of the host.
process.umask(0o077);
process.on("SIGTERM", () => void stop(0));
process.on("SIGINT", () => void stop(0));

try {
  const started = Date.now();
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new Error("PORT must be a whole number between 1 and 65535.");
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
  const level = observabilityLevel(env);
  const observabilitySocket = path.join(run, "observability.sock");
  // The application asks this setting whether there is anything to show.
  env.INSIGHTFLARE_ANALYTICS_ENGINE_DISABLED = level ? "0" : "1";
  let extend;
  if (env.INSIGHTFLARE_E2E_EXTENSION) {
    // A module that scripts/e2e.ts mounts; the image has none.
    const url = pathToFileURL(env.INSIGHTFLARE_E2E_EXTENSION);
    extend = (await import(url.href)).default;
    console.warn("[start] runs with the stand-ins of the E2E tests");
  }
  const config = writeConfig({
    application,
    data,
    run,
    port,
    env,
    extend,
    observabilitySocket: level ? observabilitySocket : undefined,
  });
  await keepRunning(
    "database",
    () =>
      launch(
        "database",
        process.execPath,
        [
          path.join(here, "sqlite-service.mjs"),
          file,
          path.join(run, "sqlite.sock"),
        ],
        { extra: "ipc" },
      ),
    (child) =>
      new Promise((resolve) => {
        child.once("message", resolve);
        child.once("exit", resolve);
      }),
  );
  if (level)
    keepTrying("observability", () =>
      launch(
        "observability",
        process.execPath,
        [
          "--max-old-space-size=128",
          path.join(here, "observability.mjs"),
          JSON.stringify({
            data,
            database: file,
            databaseSocket: path.join(run, "sqlite.sock"),
            directory: path.join(data, OBSERVABILITY),
            level,
            socket: observabilitySocket,
          }),
        ],
        { extra: "ipc" },
      ),
    );
  let since = started;
  await keepRunning("workerd", () => {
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
