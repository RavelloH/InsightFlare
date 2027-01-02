import { execFileSync, spawn } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

/**
 * The runtime only runs in the container. Its tests start it as it runs there,
 * which needs GNU tar, /proc and a recent Node.
 */
export const canRun =
  process.platform === "linux" &&
  Number(process.versions.node.split(".")[0]) >= 24;

export const runtimeFile = (name: string) =>
  fileURLToPath(new URL(`../${name}`, import.meta.url));

/** The modules are plain JavaScript without declarations. */
export const load = async (name: string) =>
  (await import(/* @vite-ignore */ runtimeFile(name))) as Record<string, any>;

const directories: string[] = [];

export function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "insightflare-docker-"));
  directories.push(directory);
  return directory;
}

export function removeTemporaryDirectories(): void {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
}

export interface Result {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: string;
}

/**
 * For NODE_OPTIONS: changes a function of node:fs before the runtime loads it,
 * for what a test cannot cause in another way.
 */
export function patchFs(directory: string, code: string): string {
  const file = path.join(directory, "patch.cjs");
  writeFileSync(
    file,
    `const fs = require("node:fs");\n${code}\nrequire("node:module").syncBuiltinESMExports();\n`,
  );
  return `--require=${file}`;
}

/** Only these variables, so that no setting of the developer gets in. */
export function runtimeEnvironment(
  env: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    NODE_NO_WARNINGS: "1",
    ...env,
  } as unknown as NodeJS.ProcessEnv;
}

export function start(
  name: string,
  args: string[],
  env: Record<string, string | undefined>,
) {
  return spawn(process.execPath, [runtimeFile(name), ...args], {
    env: runtimeEnvironment(env),
    stdio: ["pipe", "pipe", "pipe", "ipc"],
  });
}

export async function run(
  name: string,
  args: string[],
  env: Record<string, string | undefined>,
  input?: Uint8Array,
): Promise<Result> {
  const child = start(name, args, env);
  const stdout: Buffer[] = [];
  let stderr = "";
  child.stdout!.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  // The command may refuse the input before it has read all of it.
  child.stdin!.on("error", () => {});
  child.stdin!.end(input);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) =>
      resolve({ code, signal, stdout: Buffer.concat(stdout), stderr }),
    );
  });
}

export function open(file: string): DatabaseSync {
  const db = new DatabaseSync(file, { timeout: 5_000 });
  db.exec("PRAGMA journal_mode = WAL");
  return db;
}

export function query<T>(file: string, sql: string): T[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all() as T[];
  } finally {
    db.close();
  }
}

/** A version of the application: the migrations that it knows. */
export function writeMigrations(directory: string, count: number): void {
  mkdirSync(directory, { recursive: true });
  const all = [
    "CREATE TABLE users(id TEXT PRIMARY KEY);",
    "CREATE TABLE visits(id INTEGER PRIMARY KEY, path TEXT NOT NULL);",
    "ALTER TABLE visits ADD COLUMN country TEXT;",
  ];
  for (const [index, sql] of all.slice(0, count).entries())
    writeFileSync(
      path.join(directory, `000${index + 1}_step_${index + 1}.sql`),
      sql,
    );
}

export const SECRET = "0123456789abcdef0123456789abcdef";

/** A volume as the application leaves it, with `visits` visits in it. */
export async function writeVolume(
  data: string,
  migrations: string,
  visits: string[],
): Promise<void> {
  mkdirSync(data, { recursive: true });
  const { migrate } = await load("migrate.mjs");
  const { secretFingerprint } = await load("volume.mjs");
  const file = path.join(data, "insightflare.sqlite");
  await migrate({ file, migrations });
  const db = open(file);
  const insert = db.prepare("INSERT INTO visits(path) VALUES (?)");
  for (const visit of visits) insert.run(visit);
  db.close();
  const objects = path.join(data, "objects", "ingest");
  mkdirSync(objects, { recursive: true });
  const object = open(path.join(objects, "site.sqlite"));
  object.exec("CREATE TABLE log(path TEXT)");
  const log = object.prepare("INSERT INTO log VALUES (?)");
  for (const visit of visits) log.run(visit);
  object.close();
  mkdirSync(path.join(data, "kv", "blobs"), { recursive: true });
  writeFileSync(
    path.join(data, "kv", "blobs", "site"),
    `settings of ${visits.join()}`,
  );
  writeFileSync(
    path.join(data, "secrets.json"),
    JSON.stringify({
      fingerprint: secretFingerprint(SECRET),
      mainSecret: SECRET,
    }),
    { mode: 0o600 },
  );
}

/** What a volume says to the application. */
export function contentOf(data: string) {
  const paths = (file: string, table: string) =>
    query<{ path: string }>(
      path.join(data, file),
      `SELECT path FROM ${table}`,
    ).map((row) => row.path);
  return {
    database: paths("insightflare.sqlite", "visits"),
    object: paths("objects/ingest/site.sqlite", "log"),
    settings: readFileSync(path.join(data, "kv/blobs/site"), "utf8"),
    secret: JSON.parse(readFileSync(path.join(data, "secrets.json"), "utf8"))
      .mainSecret as string | undefined,
  };
}

/** Every file with its bytes, to tell whether anything has changed. */
export function snapshot(data: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(data, { recursive: true, encoding: "utf8" })
      // The lock is opened by whoever looks whether it is free.
      .filter((name) => !name.startsWith("lock"))
      .filter((name) => statSync(path.join(data, name)).isFile())
      .sort()
      .map((name) => [
        name,
        readFileSync(path.join(data, name)).toString("base64"),
      ]),
  );
}

export function tar(directory: string, names: string[]): Buffer {
  return execFileSync("tar", [
    "--create",
    `--directory=${directory}`,
    ...names,
  ]);
}

export function untar(archive: Uint8Array, directory: string): void {
  mkdirSync(directory, { recursive: true });
  execFileSync("tar", ["--extract", `--directory=${directory}`], {
    input: archive,
  });
}

export const copy = (from: string, to: string) =>
  cpSync(from, to, { recursive: true });

export const mode = (file: string) => (statSync(file).mode & 0o777).toString(8);

export async function until(
  condition: () => boolean | Promise<boolean>,
  what: string,
): Promise<void> {
  const end = Date.now() + 15_000;
  while (!(await condition())) {
    if (Date.now() > end) throw new Error(`Waited in vain: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
