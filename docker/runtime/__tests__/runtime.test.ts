import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  canRun,
  copy,
  load,
  mode,
  open,
  query,
  removeTemporaryDirectories,
  runtimeFile,
  SECRET,
  start,
  temporaryDirectory,
  until,
  writeMigrations,
} from "./support";

const WRANGLER = {
  main: "index.js",
  compatibility_date: "2026-03-01",
  compatibility_flags: ["nodejs_compat"],
  vars: { SESSION_WINDOW_MINUTES: "30", FROM_BUILD: 'a "quoted" value' },
  durable_objects: {
    bindings: [{ name: "INGEST_DO", class_name: "IngestDurableObject" }],
  },
  kv_namespaces: [{ binding: "SITE_SETTINGS_KV", id: "x" }],
  analytics_engine_datasets: [{ binding: "REQUEST_ANALYTICS", dataset: "x" }],
  triggers: { crons: ["*/30 * * * *"] },
};

function writeApplication(directory: string): string {
  mkdirSync(path.join(directory, "server", "assets"), { recursive: true });
  mkdirSync(path.join(directory, "client"));
  writeFileSync(
    path.join(directory, "server", "wrangler.json"),
    JSON.stringify(WRANGLER),
  );
  for (const name of ["index.js", "assets/a.js", "assets/a.js.map"])
    writeFileSync(path.join(directory, "server", name), "");
  return directory;
}

afterAll(removeTemporaryDirectories);

describe.runIf(canRun)("front of the application", () => {
  let front: {
    fetch: (request: unknown, env: object) => Promise<Response>;
  };
  beforeAll(async () => {
    front = (await load("front.mjs")).default;
  });

  async function pass(
    url: string,
    headers: Record<string, string>,
    env: object,
    response = new Response("ok"),
    peer = "192.0.2.10",
  ) {
    let seen: Request | undefined;
    let init: any;
    const request = Object.assign(new Request(url, { headers }), {
      cf: { clientIp: peer },
    });
    const answer = await front.fetch(request, {
      APP: {
        fetch: async (inner: Request, options: unknown) => {
          seen = inner;
          init = options;
          return response;
        },
      },
      PLACE: {},
      CLIENT_IP_HEADER: "x-forwarded-for",
      ...env,
    });
    return { seen: seen!, init, answer };
  }

  const FORGED = {
    "cf-connecting-ip": "203.0.113.1",
    "cf-ipcountry": "US",
    "true-client-ip": "203.0.113.2",
    "x-forwarded-for": "203.0.113.3",
    "x-forwarded-host": "evil.example",
    "x-forwarded-proto": "https",
    "x-real-ip": "203.0.113.4",
  };

  it("believes nothing a visitor says about the way here", async () => {
    const { seen, init } = await pass(
      "http://stats.example/collect",
      { ...FORGED, "user-agent": "browser" },
      { TRUST_PROXY: "0" },
    );
    expect(Object.fromEntries(seen.headers as any)).toEqual({
      "cf-connecting-ip": "192.0.2.10",
      "user-agent": "browser",
      "x-forwarded-proto": "http",
    });
    expect(seen.url).toBe("http://stats.example/collect");
    expect(init).toEqual({ cf: {} });
  });

  it("takes the address from the nearest proxy and not from the visitor", async () => {
    const { seen } = await pass(
      "http://stats.example/",
      { ...FORGED, "x-forwarded-for": "203.0.113.3, 198.51.100.7" },
      { TRUST_PROXY: "1" },
    );
    expect(seen.url).toBe("https://stats.example/");
    expect(Object.fromEntries(seen.headers as any)).toEqual({
      "cf-connecting-ip": "198.51.100.7",
      "x-forwarded-proto": "https",
    });
  });

  it("can read another header, and falls back to the peer", async () => {
    const env = { TRUST_PROXY: "1", CLIENT_IP_HEADER: "CF-Connecting-IP" };
    const named = await pass("http://a.example/", FORGED, env);
    expect(named.seen.headers.get("cf-connecting-ip")).toBe("203.0.113.1");
    const missing = await pass("http://a.example/", {}, env);
    expect(missing.seen.headers.get("cf-connecting-ip")).toBe("192.0.2.10");
    expect(missing.seen.url).toBe("http://a.example/");
  });

  it.each([
    ["192.0.2.1:50000", "192.0.2.1"],
    ["[::ffff:192.0.2.1]:50000", "192.0.2.1"],
    ["[2001:db8::1]:50000", "2001:db8::1"],
    ["::ffff:192.0.2.1", "192.0.2.1"],
    ["2001:db8::1", "2001:db8::1"],
    ["[2001:db8::1]", "2001:db8::1"],
  ])("gives the application %s as %s", async (peer, expected) => {
    const { seen } = await pass("http://a.example/", {}, {}, undefined, peer);
    expect(seen.headers.get("cf-connecting-ip")).toBe(expected);
  });

  it("keeps Secure on cookies unless the page has no HTTPS", async () => {
    const response = () => {
      const made = new Response("ok");
      made.headers.append("set-cookie", "a=1; HttpOnly; Secure; Path=/");
      made.headers.append("set-cookie", "b=Secure; SameSite=Lax; Secure");
      return made;
    };
    const plain = await pass("http://a.example/", {}, {}, response());
    expect(plain.answer.headers.getSetCookie()).toEqual([
      "a=1; HttpOnly; Path=/",
      "b=Secure; SameSite=Lax",
    ]);
    const secure = await pass(
      "http://a.example/",
      { "x-forwarded-proto": "https" },
      { TRUST_PROXY: "1" },
      response(),
    );
    expect(secure.answer.headers.getSetCookie()[0]).toContain("Secure");
  });
});

describe.runIf(canRun)("front of the application in workerd", () => {
  let child: ChildProcess | undefined;
  afterAll(() => child?.kill("SIGKILL"));

  it("gives the application the address alone", async () => {
    // The version that Wrangler brings; the image has one of its own.
    const wrangler = createRequire(import.meta.url).resolve(
      "wrangler/package.json",
    );
    const workerd = createRequire(wrangler)("workerd").default as string;
    const { everyAddress } = await load("config.mjs");
    const root = temporaryDirectory();
    copy(runtimeFile("front.mjs"), path.join(root, "front.mjs"));
    writeFileSync(
      path.join(root, "workerd.capnp"),
      `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "front", worker = .front), (name = "echo", worker = .echo)],
  sockets = [(name = "http", address = "${everyAddress()}:0", http = (), service = "front")],
);
const front :Workerd.Worker = (
  compatibilityDate = "2026-03-01",
  modules = [(name = "front.mjs", esModule = embed "front.mjs")],
  bindings = [(name = "APP", service = "echo"), (name = "PLACE", json = "{}")],
);
const echo :Workerd.Worker = (
  compatibilityDate = "2026-03-01",
  modules = [(name = "echo.mjs", esModule = "export default { fetch: (request) => new Response(request.headers.get('cf-connecting-ip')) }")],
);
`,
    );
    child = spawn(
      workerd,
      ["serve", "--control-fd=3", path.join(root, "workerd.capnp")],
      { stdio: ["ignore", "ignore", "inherit", "pipe"] },
    );
    let control = "";
    child.stdio[3]!.on("data", (chunk: Buffer) => (control += chunk));
    await until(() => control.includes("\n"), "workerd listens");
    const { port } = JSON.parse(control.split("\n")[0]) as { port: number };

    const addresses = ["127.0.0.1"];
    // Not every machine that runs the tests has IPv6.
    if (
      existsSync("/proc/net/if_inet6") &&
      readFileSync("/proc/net/if_inet6", "utf8").includes(`${"0".repeat(31)}1 `)
    )
      addresses.push("::1");
    for (const address of addresses) {
      const host = address.includes(":") ? `[${address}]` : address;
      const answer = await fetch(`http://${host}:${port}/`);
      expect(await answer.text()).toBe(address);
    }
  });
});

describe.runIf(canRun)("configuration of workerd", () => {
  async function config(
    env: Record<string, string>,
    extend?: unknown,
    observabilitySocket?: string,
  ) {
    const { writeConfig } = await load("config.mjs");
    const root = temporaryDirectory();
    const file = writeConfig({
      application: writeApplication(path.join(root, "app")),
      data: path.join(root, "data"),
      run: root,
      port: 8787,
      env,
      extend,
      observabilitySocket,
    });
    return { text: readFileSync(file, "utf8"), root };
  }

  it("names secrets but does not hold them", async () => {
    const { text } = await config({ MAIN_SECRET: SECRET, UNKNOWN: "x" });
    expect(text).toContain(
      `(name="MAIN_SECRET",fromEnvironment="MAIN_SECRET")`,
    );
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("UNKNOWN");
    expect(text).toContain(`(name="FROM_BUILD",text="a \\"quoted\\" value")`);
    // The entry point comes first, and source maps stay out.
    expect(text).toMatch(/modules=\[\(name="index\.js"[^\]]*"assets\/a\.js"/);
    expect(text).not.toContain("a.js.map");
  });

  it("reaches private addresses only when asked to", async () => {
    expect((await config({})).text).toContain(`network=(allow=["public"],`);
    expect(
      (await config({ INSIGHTFLARE_ALLOW_PRIVATE_NETWORK: "1" })).text,
    ).toContain(`network=(allow=["public","private"],`);
  });

  it("has nothing of the E2E tests, whatever the settings say", async () => {
    const { text, root } = await config({
      INSIGHTFLARE_E2E: "1",
      INSIGHTFLARE_E2E_CONTROL_TOKEN: "token",
    });
    expect(text).not.toMatch(/E2E|metrics|archive|ANALYTICS|Austin/);
    expect(text).toContain(`(name="PLACE",json="{}")`);
    expect(readdirSync(path.join(root, "data")).sort()).toEqual([
      "cache",
      "kv",
      "objects",
    ]);
  });

  it("observes requests only when there is a service for that", async () => {
    const { text } = await config({}, undefined, "/run/o.sock");
    expect(text).toContain(
      `(name="REQUEST_ANALYTICS",wrapped=(moduleName="insightflare:metrics",innerBindings=[(name="dataset",text="requests"),(name="service",service="observability")]))`,
    );
    // This one is not in the build: E2E builds name only the first.
    expect(text).toContain(`(name="INVOCATION_METRICS",wrapped=`);
    expect(text).toContain(`address="unix:/run/o.sock"`);
    expect((await config({})).text).not.toMatch(/insightflare:metrics|o\.sock/);
  });

  it("takes the stand-ins from the module of the E2E tests", async () => {
    const { default: extend } = (await import(
      /* @vite-ignore */ path.resolve("e2e/self-hosted/extension.mjs")
    )) as { default: unknown };
    const { text } = await config({ INSIGHTFLARE_E2E: "1" }, extend);
    expect(text).toContain("Austin");
    // Requests and work are observed as in the image, without a stand-in.
    expect(text).not.toContain("ANALYTICS");
    expect(text).toContain(
      `(name="INSIGHTFLARE_E2E",fromEnvironment="INSIGHTFLARE_E2E")`,
    );
  });
});

describe.runIf(canRun)("migrations", () => {
  it("builds the database from all files of the repository", async () => {
    const { migrate } = await load("migrate.mjs");
    const file = path.join(temporaryDirectory(), "main.sqlite");
    const migrations = path.resolve("migrations");
    const applied = await migrate({ file, migrations });
    expect(applied).toBe(
      readdirSync(migrations).filter((name) => name.endsWith(".sql")).length,
    );
    expect(await migrate({ file, migrations })).toBe(0);
    expect(query(file, "PRAGMA foreign_key_check")).toEqual([]);
  });

  it("takes back a failed file, keeps those before it and tries again", async () => {
    const { migrate } = await load("migrate.mjs");
    const root = temporaryDirectory();
    const migrations = path.join(root, "migrations");
    writeMigrations(migrations, 2);
    const broken = path.join(migrations, "0003_broken.sql");
    writeFileSync(
      broken,
      "CREATE TABLE half(id); INSERT INTO nowhere VALUES (1);",
    );
    const file = path.join(root, "main.sqlite");
    await expect(migrate({ file, migrations })).rejects.toThrow(
      "Migration 0003_broken.sql failed: no such table: nowhere",
    );
    expect(
      query(file, "SELECT name FROM sqlite_schema WHERE name = 'half'"),
    ).toEqual([]);
    writeFileSync(broken, "CREATE TABLE half(id);");
    expect(await migrate({ file, migrations })).toBe(1);
  });

  it("saves the data before an upgrade, and refuses a newer database", async () => {
    const { migrate } = await load("migrate.mjs");
    const root = temporaryDirectory();
    const migrations = path.join(root, "migrations");
    const file = path.join(root, "main.sqlite");
    const saved: string[] = [];
    const beforeUpgrade = async (name: string) => void saved.push(name);
    writeMigrations(migrations, 2);
    await migrate({ file, migrations, beforeUpgrade });
    expect(saved).toEqual([]);
    writeMigrations(migrations, 3);
    await migrate({ file, migrations, beforeUpgrade });
    expect(saved).toEqual(["0003_step_3"]);
    rmSync(path.join(migrations, "0003_step_3.sql"));
    await expect(migrate({ file, migrations })).rejects.toThrow(
      "used by a newer version (it has 0003_step_3.sql)",
    );
  });
});

describe.runIf(canRun)("start", { timeout: 30_000 }, () => {
  const running = new Set<ChildProcess>();
  afterEach(() => {
    for (const child of running) child.kill("SIGKILL");
  });

  function prepare(migrationCount = 2) {
    const root = temporaryDirectory();
    const migrations = path.join(root, "migrations");
    writeMigrations(migrations, migrationCount);
    const workerd = path.join(root, "workerd");
    // Says that it listens, and runs until it is stopped.
    writeFileSync(
      workerd,
      `#!/bin/bash\necho "$MAIN_SECRET $INSIGHTFLARE_ANALYTICS_ENGINE_DISABLED" > ${root}/seen\necho ready >&3\nexec sleep 60\n`,
    );
    chmodSync(workerd, 0o755);
    const env = {
      INSIGHTFLARE_APPLICATION_DIR: writeApplication(path.join(root, "app")),
      INSIGHTFLARE_DATA_DIR: path.join(root, "data"),
      INSIGHTFLARE_MIGRATIONS_DIR: migrations,
      INSIGHTFLARE_RUN_DIR: path.join(root, "run"),
      INSIGHTFLARE_WORKERD: workerd,
    };
    return { root, data: env.INSIGHTFLARE_DATA_DIR, env, migrations };
  }

  async function launch(env: Record<string, string>) {
    const child = start("start.mjs", [], env);
    running.add(child);
    let words = "";
    const add = (chunk: Buffer) => (words += chunk.toString());
    child.stdout!.on("data", add);
    child.stderr!.on("data", add);
    let code: number | null | undefined;
    const ended = new Promise<number | null>((resolve) =>
      child.once("close", (exit) => {
        running.delete(child);
        code = exit;
        resolve(exit);
      }),
    );
    await until(
      () => words.includes("listening on port") || code !== undefined,
      "start.mjs listens or ends",
    );
    return {
      child,
      words: () => words,
      stop: () => {
        child.kill("SIGTERM");
        return ended;
      },
      ended,
    };
  }
  it("goes on when the service that observes cannot run", async () => {
    const { data, env } = prepare();
    mkdirSync(data);
    // A file where its directory should be.
    writeFileSync(path.join(data, "observability"), "");
    const { words, child, stop } = await launch(env);
    await until(
      () => words().split("observability stopped").length > 2,
      "the service has stopped twice",
    );
    expect(words()).toContain("again in 5 s");
    expect(child.exitCode).toBeNull();
    expect(await stop()).toBe(0);
  });

  it("observes nothing when that is off", async () => {
    const { root, data, env } = prepare();
    const { stop } = await launch({
      ...env,
      INSIGHTFLARE_OBSERVABILITY: "off",
    });
    expect(readFileSync(path.join(root, "seen"), "utf8")).toMatch(/ 1\n$/);
    expect(existsSync(path.join(data, "observability"))).toBe(false);
    expect(await stop()).toBe(0);
  });

  it("makes a secret and a password once, and keeps both private", async () => {
    const { root, data, env } = prepare();
    const first = await launch(env);
    expect(first.words()).toContain("applied 2 migrations");
    const note = path.join(data, "first-password.txt");
    expect(first.words()).toContain(`password in ${note}`);
    const password = readFileSync(note, "utf8").trim();
    expect(password).toMatch(/^[\w-]{16}$/);
    expect(first.words()).not.toContain(password);
    expect(await first.stop()).toBe(0);
    const { mainSecret } = JSON.parse(
      readFileSync(path.join(data, "secrets.json"), "utf8"),
    );
    expect(mainSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(first.words()).not.toContain(mainSecret);
    expect(readFileSync(path.join(root, "seen"), "utf8")).toBe(
      `${mainSecret} 0\n`,
    );
    for (const name of [
      "secrets.json",
      "first-password.txt",
      "insightflare.sqlite",
    ])
      expect(mode(path.join(data, name))).toBe("600");

    const second = await launch(env);
    expect(second.words()).not.toContain("first sign-in");
    await second.stop();
    expect(readFileSync(path.join(root, "seen"), "utf8")).toBe(
      `${mainSecret} 0\n`,
    );
  });

  it("does not copy the operator's own secret, and insists on it", async () => {
    const { data, env } = prepare();
    const first = await launch({ ...env, MAIN_SECRET: SECRET });
    await first.stop();
    expect(readFileSync(path.join(data, "secrets.json"), "utf8")).not.toContain(
      SECRET,
    );
    const without = await launch(env);
    expect(await without.ended).toBe(1);
    expect(without.words()).toContain("Set MAIN_SECRET to the value");
    const other = await launch({ ...env, MAIN_SECRET: "x".repeat(32) });
    expect(await other.ended).toBe(1);
    expect(other.words()).toContain("is not the one this volume was used with");
    const short = await launch({ ...env, MAIN_SECRET: "short" });
    expect(await short.ended).toBe(1);
    expect(short.words()).toContain("at least 32 characters");
  });

  it("saves the volume before an upgrade", async () => {
    const { data, env, migrations } = prepare();
    await (await launch(env)).stop();
    writeMigrations(migrations, 3);
    const upgraded = await launch(env);
    await upgraded.stop();
    expect(readdirSync(path.join(data, "backups"))).toEqual([
      expect.stringMatching(/^before-0003_step_3-.*\.tar\.zst$/),
    ]);
    expect(upgraded.words()).toContain("before the upgrade");
  });

  it("starts a part again that stops, and ends when that does not help", async () => {
    const { env } = prepare();
    const working = await launch(env);
    const pid = (name: string) =>
      readdirSync("/proc").find((id) => {
        if (!/^\d+$/.test(id)) return false;
        try {
          return (
            readFileSync(`/proc/${id}/cmdline`, "utf8").includes(name) &&
            new RegExp(`\\) \\S ${working.child.pid} `).test(
              readFileSync(`/proc/${id}/stat`, "utf8"),
            )
          );
        } catch {
          return false;
        }
      });
    const first = pid("sqlite-service.mjs");
    process.kill(Number(first), "SIGKILL");
    await until(
      () => ![first, undefined].includes(pid("sqlite-service.mjs")),
      "the database service runs again",
    );
    expect(working.words()).toContain("database stopped (SIGKILL)");
    expect(await working.stop()).toBe(0);

    const broken = await launch({ ...env, INSIGHTFLARE_DB_READERS: "two" });
    expect(await broken.ended).toBe(1);
    expect(broken.words()).toContain("database keeps stopping; giving up");
  });

  it("does not share its volume", async () => {
    const { env } = prepare();
    const first = await launch(env);
    const second = await launch({
      ...env,
      INSIGHTFLARE_RUN_DIR: `${env.INSIGHTFLARE_RUN_DIR}-2`,
    });
    expect(await second.ended).toBe(1);
    expect(second.words()).toContain("The volume is in use");
    await first.stop();
  });

  it("completes a restore that was interrupted", async () => {
    const { data, env } = prepare();
    await (await launch(env)).stop();
    mkdirSync(path.join(data, "unfinished-restore"));
    const db = open(path.join(data, "insightflare.sqlite"));
    db.exec("INSERT INTO visits(path) VALUES ('/old')");
    db.exec(
      `VACUUM INTO '${path.join(data, "unfinished-restore", "insightflare.sqlite")}'`,
    );
    db.exec("DELETE FROM visits");
    db.close();
    writeFileSync(
      path.join(data, "unfinished-restore", "secrets.json"),
      readFileSync(path.join(data, "secrets.json")),
    );
    writeFileSync(
      path.join(data, "restore.json"),
      JSON.stringify({
        step: "keep",
        from: "unfinished-restore",
        to: "replaced-1",
      }),
    );
    const next = await launch(env);
    expect(next.words()).toContain("completed a restore that was interrupted");
    await next.stop();
    expect(
      query(path.join(data, "insightflare.sqlite"), "SELECT path FROM visits"),
    ).toEqual([{ path: "/old" }]);
    expect(existsSync(path.join(data, "replaced-1"))).toBe(true);
  });
});
