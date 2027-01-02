import { type ChildProcess, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  canRun,
  contentOf,
  copy,
  load,
  mode,
  open,
  patchFs,
  query,
  removeTemporaryDirectories,
  run,
  runtimeEnvironment,
  runtimeFile,
  SECRET,
  snapshot,
  tar,
  temporaryDirectory,
  untar,
  until,
  writeMigrations,
  writeVolume,
} from "./support";

const SUMMARY = "insightflare-backup.json";
const ENTRIES = [
  SUMMARY,
  "secrets.json",
  "insightflare.sqlite",
  "objects",
  "kv",
];

describe.runIf(canRun)("backup and restore", { timeout: 30_000 }, () => {
  let root: string;
  let migrations: string;
  /** A volume with two visits and its backup; tests work on copies. */
  let original: string;
  let backup: Buffer;
  let data: string;
  let volume: Record<string, any>;

  const env = (more: Record<string, string> = {}, directory = data) => ({
    INSIGHTFLARE_DATA_DIR: directory,
    INSIGHTFLARE_MIGRATIONS_DIR: migrations,
    INSIGHTFLARE_RUN_DIR: path.join(root, "run"),
    ...more,
  });
  const unfinished = (directory = data) =>
    readdirSync(directory).filter((name) => name.startsWith("unfinished-"));
  const replaced = (directory = data) =>
    readdirSync(directory)
      .filter((name) => name.startsWith("replaced-"))
      .sort();

  beforeAll(async () => {
    root = temporaryDirectory();
    migrations = path.join(root, "migrations");
    writeMigrations(migrations, 2);
    original = path.join(root, "original");
    await writeVolume(original, migrations, ["/one", "/two"]);
    volume = await load("volume.mjs");
    const result = await run("backup.mjs", ["-"], env({}, original));
    expect(result.stderr).toContain("[backup] Saved");
    expect(result.code).toBe(0);
    backup = result.stdout;
  });
  beforeEach(async () => {
    data = path.join(temporaryDirectory(), "data");
    await writeVolume(data, migrations, ["/other"]);
  });
  afterAll(removeTemporaryDirectories);

  describe("of a stopped application", () => {
    it("brings everything back on an empty volume", async () => {
      const empty = temporaryDirectory();
      const result = await run("restore.mjs", ["-"], env({}, empty), backup);
      expect(result.stderr).toContain("Done. Start the application again.");
      expect(result.code).toBe(0);
      expect(contentOf(empty)).toEqual({
        database: ["/one", "/two"],
        object: ["/one", "/two"],
        settings: "settings of /one,/two",
        secret: SECRET,
      });
      expect(replaced(empty)).toEqual([]);
      expect(unfinished(empty)).toEqual([]);
    });

    it("lets nobody else read what it writes", async () => {
      await run("backup.mjs", [], env());
      const [name] = readdirSync(path.join(data, "backups"));
      expect(name).toMatch(/^insightflare-\d{8}-\d{6}\.tar\.zst$/);
      expect(mode(path.join(data, "backups"))).toBe("700");
      expect(mode(path.join(data, "backups", name!))).toBe("600");
      const empty = temporaryDirectory();
      await run("restore.mjs", ["-"], env({}, empty), backup);
      for (const file of ["insightflare.sqlite", "secrets.json"])
        expect(mode(path.join(empty, file))).toBe("600");
      expect(mode(path.join(empty, "objects"))).toBe("700");
    });

    it("holds neither the cache nor other backups", async () => {
      for (const name of ["cache", "backups", "replaced-20270101-000000"]) {
        mkdirSync(path.join(data, name));
        writeFileSync(path.join(data, name, "file"), "x");
      }
      const result = await run("backup.mjs", ["-"], env());
      const directory = temporaryDirectory();
      untar(zstdDecompressSync(result.stdout), directory);
      expect(readdirSync(directory).sort()).toEqual([...ENTRIES].sort());
      expect(unfinished()).toEqual([]);
    });

    it("takes a file from backups/ by its name", async () => {
      await run("backup.mjs", [], env());
      const [name] = readdirSync(path.join(data, "backups"));
      const db = open(path.join(data, "insightflare.sqlite"));
      db.exec("DELETE FROM visits");
      db.close();
      const result = await run("restore.mjs", [name!], env());
      expect(result.code).toBe(0);
      expect(contentOf(data).database).toEqual(["/other"]);
      expect(readdirSync(path.join(data, "backups"))).toEqual([name]);
    });

    it("does not save a damaged database", async () => {
      const file = path.join(data, "insightflare.sqlite");
      const bytes = readFileSync(file);
      bytes.fill(7, 4_096 * 2, 4_096 * 3);
      writeFileSync(file, bytes);
      const result = await run("backup.mjs", [], env());
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("nothing was saved");
      expect(existsSync(path.join(data, "backups"))).toBe(false);
      expect(unfinished()).toEqual([]);
    });

    it("says that there is nothing to save, and how it is used", async () => {
      const empty = temporaryDirectory();
      expect((await run("backup.mjs", ["-"], env({}, empty))).stderr).toContain(
        "The volume has no data yet.",
      );
      expect((await run("backup.mjs", ["file"], env())).stderr).toContain(
        "Use: backup [-] [--without-secret]",
      );
    });
  });

  describe("the secret", () => {
    it("can be left out, and is then needed for the restore", async () => {
      const { stdout, stderr } = await run(
        "backup.mjs",
        ["-", "--without-secret"],
        env(),
      );
      expect(stderr).toContain("It does not hold MAIN_SECRET");
      expect(zstdDecompressSync(stdout).includes(SECRET)).toBe(false);

      const empty = temporaryDirectory();
      const without = await run("restore.mjs", ["-"], env({}, empty), stdout);
      expect(without.stderr).toContain("The backup does not hold its secret.");
      const wrong = await run(
        "restore.mjs",
        ["-"],
        env({ MAIN_SECRET: "x".repeat(32) }, empty),
        stdout,
      );
      expect(wrong.stderr).toContain(
        "MAIN_SECRET is not the one the backup was made with.",
      );
      expect([without.code, wrong.code]).toEqual([1, 1]);
      expect(existsSync(path.join(empty, "insightflare.sqlite"))).toBe(false);

      const right = await run(
        "restore.mjs",
        ["-"],
        env({ MAIN_SECRET: SECRET }, empty),
        stdout,
      );
      expect(right.code).toBe(0);
      expect(contentOf(empty)).toMatchObject({
        database: ["/other"],
        secret: undefined,
      });
    });

    it("appears in no message", async () => {
      const empty = temporaryDirectory();
      const messages = [
        (await run("backup.mjs", ["-"], env())).stderr,
        (await run("restore.mjs", ["-"], env({}, empty), backup)).stderr,
      ].join("");
      expect(messages).not.toContain(SECRET);
    });
  });

  describe("replacing data", () => {
    it("does not show what was observed before with the restored data", async () => {
      const note = (directory: string) =>
        path.join(directory, "observability", "note");
      mkdirSync(path.dirname(note(data)));
      writeFileSync(note(data), "before");
      await run("restore.mjs", ["-"], env(), backup);
      expect(existsSync(note(data))).toBe(false);
      await run("restore.mjs", ["--undo"], env());
      expect(readFileSync(note(data), "utf8")).toBe("before");
    });

    it("keeps what was there, and brings it back as often as asked", async () => {
      const before = contentOf(data);
      const after = contentOf(original);
      await run("restore.mjs", ["-"], env(), backup);
      expect(contentOf(data)).toEqual(after);
      expect(contentOf(path.join(data, replaced()[0]!))).toEqual(before);

      for (const expected of [before, after, before]) {
        const undone = await run("restore.mjs", ["--undo"], env());
        expect(undone.code).toBe(0);
        expect(contentOf(data)).toEqual(expected);
        expect(replaced()).toHaveLength(1);
      }
    });

    it("has nothing to undo on a volume without a restore", async () => {
      const before = snapshot(data);
      const result = await run("restore.mjs", ["--undo"], env());
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("No restore has replaced anything here.");
      expect(snapshot(data)).toEqual(before);
    });

    it("drops the cache, which has answers from the old data", async () => {
      mkdirSync(path.join(data, "cache"));
      writeFileSync(path.join(data, "cache", "answer"), "old");
      await run("restore.mjs", ["-"], env(), backup);
      expect(existsSync(path.join(data, "cache"))).toBe(false);
    });

    it("refuses while the application has the volume", async () => {
      const before = snapshot(data);
      const lock = volume.lockVolume(data);
      try {
        for (const args of [["-"], ["--undo"]]) {
          const result = await run("restore.mjs", args, env(), backup);
          expect(result.code).toBe(1);
          expect(result.stderr).toContain("The application is running.");
        }
        const check = await run("restore.mjs", ["--check", "-"], env(), backup);
        expect(check.stderr).toContain("complete and can be restored here");
        expect(check.code).toBe(0);
      } finally {
        lock.release();
      }
      expect(snapshot(data)).toEqual(before);
    });

    it("accepts an older version and refuses a newer one", async () => {
      const older = path.join(temporaryDirectory(), "older");
      writeMigrations(older, 1);
      const newer = path.join(temporaryDirectory(), "newer");
      writeMigrations(newer, 3);
      const before = snapshot(data);
      const refused = await run(
        "restore.mjs",
        ["-"],
        env({ INSIGHTFLARE_MIGRATIONS_DIR: older }),
        backup,
      );
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("made by a newer version");
      expect(snapshot(data)).toEqual(before);
      const accepted = await run(
        "restore.mjs",
        ["-"],
        env({ INSIGHTFLARE_MIGRATIONS_DIR: newer }),
        backup,
      );
      expect(accepted.code).toBe(0);
    });
  });

  describe("a file that is not a good backup", () => {
    /** Changes the unpacked backup and packs it again. */
    const repack = (
      change: (directory: string) => void,
      entries: string[] = ENTRIES,
    ) => {
      const directory = temporaryDirectory();
      untar(zstdDecompressSync(backup), directory);
      change(directory);
      return zstdCompressSync(tar(directory, entries));
    };
    const withByteChanged = (at: number) => {
      const bytes = Buffer.from(backup);
      const index = Math.floor((bytes.length - 1) * at);
      bytes[index]! ^= 1;
      return bytes;
    };

    // Node 24 does not notice that the end is missing. The image has Node 26.
    const noticesMissingEnd = Number(process.versions.node.split(".")[0]) >= 26;

    it.each<[string, () => Uint8Array, RegExp | string]>([
      ["a changed byte", () => withByteChanged(0.5), "damaged"],
      ["a changed checksum", () => withByteChanged(1), "damaged"],
      [
        "half of it",
        () => backup.subarray(0, backup.length / 2),
        /damaged|not a backup/,
      ],
      ...(noticesMissingEnd
        ? [
            ["all but its end", () => backup.subarray(0, -4), "incomplete"] as [
              string,
              () => Uint8Array,
              string,
            ],
          ]
        : []),
      ["nothing", () => Buffer.alloc(0), /damaged|not a backup/],
      ["some text", () => Buffer.from("hello"), "damaged"],
      [
        "another archive",
        () => zstdCompressSync(Buffer.alloc(5_000, "x")),
        "not a backup of InsightFlare",
      ],
      [
        "a summary that never ends",
        () =>
          repack((directory) =>
            writeFileSync(path.join(directory, SUMMARY), " ".repeat(70_000)),
          ),
        "not a backup of InsightFlare",
      ],
      [
        "a missing file",
        () =>
          repack((directory) =>
            rmSync(path.join(directory, "objects/ingest/site.sqlite")),
          ),
        "has 2 files instead of 3",
      ],
      [
        "a file that does not belong there",
        () =>
          repack(
            (directory) => writeFileSync(path.join(directory, "extra"), "x"),
            [...ENTRIES, "extra"],
          ),
        "unexpected entry: extra",
      ],
      [
        "a link to another file",
        () =>
          repack((directory) =>
            symlinkSync("ingest", path.join(directory, "objects/link")),
          ),
        "unexpected entry: objects/link",
      ],
      [
        "a link out of the volume",
        () =>
          repack((directory) =>
            symlinkSync("/etc/passwd", path.join(directory, "objects/link")),
          ),
        // Some versions of tar leave a file in its place.
        /unexpected entry: objects\/link|has 4 files instead of 3/,
      ],
      [
        "a path that leads out of the volume",
        () =>
          repack(
            (directory) =>
              writeFileSync(path.join(directory, "objects/x"), "x"),
            [
              "--absolute-names",
              "--transform=s,^objects/x$,../../escaped,",
              ...ENTRIES,
              "objects/x",
            ],
          ),
        "could not be unpacked",
      ],
    ])("refuses %s and changes nothing", async (_name, make, words) => {
      const before = snapshot(data);
      for (const args of [["-"], ["--check", "-"]]) {
        const result = await run("restore.mjs", args, env(), make());
        expect(result.code).toBe(1);
        expect(result.stderr).toMatch(words);
        expect(result.stderr).toContain("was not changed");
      }
      expect(snapshot(data)).toEqual(before);
      expect(unfinished()).toEqual([]);
      expect(existsSync(path.join(data, "..", "escaped"))).toBe(false);
      expect(existsSync(path.join(data, "escaped"))).toBe(false);
    });

    it("finds a damaged database in a complete file when asked to check", async () => {
      const file = repack((directory) => {
        const name = path.join(directory, "insightflare.sqlite");
        const bytes = readFileSync(name);
        bytes.fill(7, 4_096 * 2, 4_096 * 3);
        writeFileSync(name, bytes);
      });
      const result = await run("restore.mjs", ["--check", "-"], env(), file);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("insightflare.sqlite is damaged");
    });

    it("says that a named file does not exist", async () => {
      const result = await run("restore.mjs", ["nothing.tar.zst"], env());
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("ENOENT");
      expect(unfinished()).toEqual([]);
    });
  });

  describe("without enough space", () => {
    const freeMegabytes = (megabytes: number) =>
      patchFs(
        temporaryDirectory(),
        `fs.statfsSync = () => ({ bavail: ${megabytes}, bsize: 2 ** 20 });`,
      );

    it("refuses a restore before it unpacks anything", async () => {
      const before = snapshot(data);
      const result = await run(
        "restore.mjs",
        ["-"],
        env({ NODE_OPTIONS: freeMegabytes(256) }),
        backup,
      );
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("Not enough space on the volume");
      expect(snapshot(data)).toEqual(before);
    });

    it("stops a backup that would leave the application too little", async () => {
      const result = await run(
        "backup.mjs",
        [],
        env({ NODE_OPTIONS: freeMegabytes(255) }),
      );
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("Not enough space on the volume");
      expect(existsSync(path.join(data, "backups"))).toBe(false);
      expect(unfinished()).toEqual([]);
    });
  });

  describe("interrupted", () => {
    it("is all old or all new after a kill at any change of a name", async () => {
      const old = contentOf(data);
      const fresh = contentOf(original);
      const outcomes: string[] = [];
      for (let step = 1; ; step += 1) {
        const work = path.join(temporaryDirectory(), "data");
        copy(data, work);
        const result = await run(
          "restore.mjs",
          ["-"],
          env(
            {
              NODE_OPTIONS: patchFs(
                temporaryDirectory(),
                `let left = ${step};
                 for (const name of ["renameSync", "rmSync"]) {
                   const original = fs[name];
                   fs[name] = (...args) => {
                     if (--left === 0) process.kill(process.pid, "SIGKILL");
                     return original(...args);
                   };
                 }`,
              ),
            },
            work,
          ),
          backup,
        );
        if (result.code === 0) {
          // All of them have been tried.
          expect(contentOf(work)).toEqual(fresh);
          break;
        }
        expect(result.signal).toBe("SIGKILL");
        // What start.mjs does first.
        const completed = volume.completeRestore(work);
        volume.removeUnfinished(work);
        expect(contentOf(work)).toEqual(completed ? fresh : old);
        if (completed)
          expect(contentOf(path.join(work, replaced(work)[0]!))).toEqual(old);
        else expect(replaced(work)).toEqual([]);
        expect(unfinished(work)).toEqual([]);
        expect(existsSync(path.join(work, "restore.json"))).toBe(false);
        outcomes.push(completed ? "new" : "old");
      }
      expect(outcomes.join(" ")).toMatch(/^old( old)*( new){10,}$/);
    });

    it("says that the next start completes it", async () => {
      // Renaming the second part of the old data fails once.
      const result = await run(
        "restore.mjs",
        ["-"],
        env({
          NODE_OPTIONS: patchFs(
            temporaryDirectory(),
            `const original = fs.renameSync;
             fs.renameSync = (from, to) => {
               if (from.endsWith("/objects")) throw new Error("disk error");
               original(from, to);
             };`,
          ),
        }),
        backup,
      );
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("disk error");
      expect(result.stderr).not.toContain("was not changed");
      expect(volume.completeRestore(data)).toBe(true);
      expect(contentOf(data)).toEqual(contentOf(original));
    });
  });

  describe("of a running application", () => {
    /**
     * In place of workerd: like the Durable Objects, it stores each number in
     * its own database before it hands it to the main one.
     */
    const APPLICATION = `
      import { DatabaseSync } from "node:sqlite";
      const open = (name) => {
        const db = new DatabaseSync(process.env.DATA + "/" + name, { timeout: 5000 });
        db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF");
        return db;
      };
      const object = open("objects/ingest/site.sqlite").prepare("INSERT INTO log VALUES (?)");
      const main = open("insightflare.sqlite").prepare("INSERT INTO visits(path) VALUES (?)");
      let count = 0;
      const store = () => {
        for (let i = 0; i < 20; i += 1) {
          count += 1;
          object.run(String(count));
          main.run(String(count));
        }
        setImmediate(store);
      };
      store();
      process.stdout.write("running");
    `;
    const applications = new Set<ChildProcess>();
    let lock: { release: () => void };

    async function startApplication() {
      const script = path.join(temporaryDirectory(), "application.mjs");
      writeFileSync(script, APPLICATION);
      const child = spawn(
        process.execPath,
        [script, path.join(root, "run", "config.capnp")],
        {
          argv0: "workerd",
          env: runtimeEnvironment({ DATA: data }),
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      applications.add(child);
      await new Promise((resolve) => child.stdout!.once("data", resolve));
      return child;
    }
    const state = (pid: number) =>
      readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)![0]!;
    const count = () =>
      query<{ n: number }>(
        path.join(data, "insightflare.sqlite"),
        "SELECT count(*) AS n FROM visits",
      )[0]!.n;

    beforeEach(() => {
      // As start.mjs holds it.
      lock = volume.lockVolume(data);
      return () => {
        for (const child of applications) child.kill("SIGKILL");
        applications.clear();
        lock.release();
      };
    });

    it("shows all databases at the same moment", async () => {
      const child = await startApplication();
      for (let round = 0; round < 4; round += 1) {
        const result = await run("backup.mjs", ["-"], env());
        expect(result.stderr).toContain("the application waited");
        expect(result.code).toBe(0);
        const restored = temporaryDirectory();
        await run("restore.mjs", ["-"], env({}, restored), result.stdout);
        const { database, object } = contentOf(restored);
        expect(database.length).toBeGreaterThan(20);
        // At most the one that was on its way.
        expect(object.slice(0, database.length)).toEqual(database);
        expect(object.length - database.length).toBeLessThanOrEqual(1);
      }
      expect(unfinished()).toEqual([]);
      const before = count();
      await until(() => count() > before, "the application goes on");
      expect(state(child.pid!)).not.toBe("T");
    });

    it("lets the application go on when it is killed in the pause", async () => {
      // Many objects make the pause long enough to hit it.
      const objects = path.join(data, "objects", "ingest");
      for (let index = 0; index < 1_500; index += 1)
        copyFileSync(
          path.join(objects, "site.sqlite"),
          path.join(objects, `site-${index}.sqlite`),
        );
      const { pid } = await startApplication();
      let paused = 0;
      for (let attempt = 0; attempt < 10 && !paused; attempt += 1) {
        const child = spawn(process.execPath, [runtimeFile("backup.mjs")], {
          env: runtimeEnvironment(env()),
          stdio: "ignore",
        });
        const ended = new Promise((resolve) => child.once("exit", resolve));
        while (child.exitCode === null && child.signalCode === null) {
          if (state(pid!) === "T") {
            child.kill("SIGKILL");
            paused = performance.now();
            break;
          }
          await new Promise((resolve) => setImmediate(resolve));
        }
        await ended;
      }
      expect(paused).toBeGreaterThan(0);
      await until(() => state(pid!) !== "T", "the application goes on");
      // Not only after the five seconds for a backup that is stuck.
      expect(performance.now() - paused).toBeLessThan(3_000);
    });

    it("leaves nothing behind when it is interrupted", async () => {
      await startApplication();
      const child = spawn(process.execPath, [runtimeFile("backup.mjs")], {
        env: runtimeEnvironment(
          env({
            // Long enough to be interrupted in the middle.
            NODE_OPTIONS: patchFs(
              temporaryDirectory(),
              `const original = fs.mkdirSync;
               fs.mkdirSync = (directory, options) => {
                 if (/unfinished-backup/.test(directory)) setTimeout(() => process.kill(process.pid, "SIGTERM"), 1);
                 return original(directory, options);
               };`,
            ),
          }),
        ),
        stdio: ["ignore", "ignore", "pipe"],
      });
      let words = "";
      child.stderr!.on("data", (chunk: Buffer) => (words += chunk.toString()));
      const code = await new Promise((resolve) => child.once("close", resolve));
      expect(words).toContain("nothing was saved: interrupted");
      expect(code).toBe(1);
      expect(unfinished()).toEqual([]);
      expect(existsSync(path.join(data, "backups"))).toBe(false);
    });

    it("gives up when the application cannot be found", async () => {
      // The lock is held, but nothing like workerd runs.
      const result = await run(
        "backup.mjs",
        [],
        env({
          NODE_OPTIONS: patchFs(
            temporaryDirectory(),
            "Atomics.wait = () => 'timed-out';",
          ),
        }),
      );
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("could not be read at one moment");
      expect(unfinished()).toEqual([]);
    });
  });

  it("removes unfinished work but nothing else", () => {
    mkdirSync(path.join(data, "unfinished-restore-1", "objects"), {
      recursive: true,
    });
    mkdirSync(path.join(data, "replaced-1"));
    renameSync(
      path.join(data, "kv/blobs/site"),
      path.join(data, "kv/blobs/unfinished-site"),
    );
    volume.removeUnfinished(data);
    expect(readdirSync(data).sort()).toEqual(
      expect.arrayContaining(["insightflare.sqlite", "replaced-1"]),
    );
    expect(unfinished()).toEqual([]);
    expect(existsSync(path.join(data, "kv/blobs/unfinished-site"))).toBe(true);
  });
});
