// Explicit local-only integration; receiver checkout is required as an argument.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const sender = process.cwd();
if (!process.argv[2])
  throw new Error(
    "Usage: node scripts/test-pulse-integration.mjs <Pulse checkout>",
  );
const pulse = resolve(process.argv[2]),
  state = await mkdtemp(join(tmpdir(), "pulse-integration-"));
const wrangler = join(pulse, "node_modules", "wrangler", "bin", "wrangler.js");
const env = { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" };
const run = (file, args, cwd, extra = {}) =>
  new Promise((res, rej) => {
    const p = spawn(process.execPath, [file, ...args], {
      cwd,
      env: { ...env, ...extra },
      stdio: "inherit",
    });
    p.once("error", rej);
    p.once("exit", (code) =>
      code === 0 ? res() : rej(new Error("Child exit " + code)),
    );
  });
const port = await new Promise((res, rej) => {
  const s = createServer();
  s.on("error", rej);
  s.listen(0, "127.0.0.1", () => {
    const p = s.address().port;
    s.close(() => res(p));
  });
});
const origin = "http://127.0.0.1:" + port,
  token = "synthetic-local-integration-token-123456789";
let child;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  await run(
    join(pulse, "node_modules", "vite", "bin", "vite.js"),
    ["build"],
    pulse,
  );
  await run(
    wrangler,
    ["d1", "migrations", "apply", "DB", "--local", "--persist-to", state],
    pulse,
  );
  child = spawn(
    process.execPath,
    [
      wrangler,
      "dev",
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--persist-to",
      state,
      "--var",
      "INGEST_ENABLED:1",
      "--var",
      "ADMIN_TOKEN:" + token,
    ],
    { cwd: pulse, env, stdio: "inherit" },
  );
  let ready = false;
  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) throw new Error("Worker exited");
    try {
      ready = (await fetch(origin + "/healthz")).ok;
    } catch {}
    if (ready) break;
    await sleep(500);
  }
  assert(ready, "Local receiver not ready");
  await run(
    join(sender, "node_modules", "vitest", "vitest.mjs"),
    [
      "run",
      "src/lib/edge/performance-report/__tests__/pulse-integration.test.ts",
    ],
    sender,
    { PULSE_LOCAL_TEST_ORIGIN: origin, PULSE_LOCAL_TEST_TOKEN: token },
  );
} finally {
  if (child && child.exitCode === null) {
    if (process.platform === "win32")
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
      });
    else child.kill();
    await Promise.race([
      new Promise((r) => child.once("exit", r)),
      sleep(3000),
    ]);
  }
  await rm(state, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 200,
  }).catch(() => {});
}
