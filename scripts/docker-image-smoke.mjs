// Starts a Docker image the way docker/compose.yaml does, uses it, and then lets
// it take over the volume of the image it replaces.
//
//   node scripts/docker-image-smoke.mjs <image> [<image it replaces>]
//
// Without a second image it replaces itself. The E2E tests mount a test build of
// the application, so only this checks what the image itself contains.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";

const [image, replaced = image] = process.argv.slice(2);
assert(image, "Name the image to check.");

const project = `insightflare-smoke-${process.pid}`;
const REPORT_TIMEOUT_MS = 120_000;
const DOMAIN = "shop.example";
const BROWSER =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

const compose = (run, args, options = {}) =>
  execFileSync(
    "docker",
    ["compose", "-p", project, "-f", "docker/compose.yaml", ...args],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        ...process.env,
        INSIGHTFLARE_IMAGE: run,
        INSIGHTFLARE_PORT: "127.0.0.1:0",
      },
      ...options,
    },
  );

/** Waits for the health check of the image and returns the address. */
function start(run) {
  compose(run, [
    "up",
    "--detach",
    "--no-build",
    "--pull=never",
    "--force-recreate",
    "--wait",
    "--wait-timeout=120",
  ]);
  const address = compose(run, ["port", "insightflare", "8787"]).trim();
  console.log(`${run} is healthy`);
  return `http://${address}`;
}

let base;
let cookie = "";
async function request(path, { body, ...options } = {}) {
  const response = await fetch(new URL(path, base), {
    ...options,
    ...(body && { method: "POST", body: JSON.stringify(body) }),
    headers: {
      "content-type": "application/json",
      "user-agent": BROWSER,
      cookie,
      ...options.headers,
    },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  assert(response.ok, `${path}: ${response.status} ${text.slice(0, 300)}`);
  return { response, text };
}
const json = async (path, options) =>
  JSON.parse((await request(path, options)).text).data;

async function signIn() {
  const password = compose(image, [
    "exec",
    "-T",
    "insightflare",
    "cat",
    "/data/first-password.txt",
  ]).trim();
  const { response } = await request("/api/public/session", {
    body: { username: "admin", password },
  });
  cookie = response.headers.getSetCookie()[0].split(";")[0];
}

async function pagesAndFiles(siteId) {
  const { text: page } = await request("/");
  const files = [...page.matchAll(/["'(](\/assets\/[^"')]+\.(?:js|css))/gu)];
  assert(files.length > 0, "The page names no script or style.");
  for (const file of new Set(files.map((match) => match[1])))
    await request(file);
  const { text: script } = await request(`/script.js?siteId=${siteId}`);
  assert(script.length > 2_000, "The tracking script is too short.");
}

const startedAt = Date.now();
function visit(siteId, pathname) {
  const now = Date.now();
  return request("/collect", {
    headers: { origin: `https://${DOMAIN}` },
    body: {
      siteId,
      kind: "pageview",
      visitId: randomUUID(),
      sessionId: randomUUID(),
      visitorId: randomUUID(),
      pathname,
      hostname: DOMAIN,
      title: pathname,
      startedAt: now,
      timestamp: now,
    },
  });
}

/**
 * Opens the realtime view. Visits also reach the main database after one minute
 * instead of three while somebody has it open.
 */
async function watch(siteId) {
  const address = new URL(`/api/private/realtime/ws?siteId=${siteId}`, base);
  const socket = new WebSocket(address.href.replace("http", "ws"), {
    headers: { cookie, origin: base },
  });
  const [{ data }] = await once(socket, "message", {
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(JSON.parse(data).type, "snapshot", "First realtime message");
  return socket;
}

async function reportShows(siteId, views) {
  const deadline = Date.now() + REPORT_TIMEOUT_MS;
  let seen;
  do {
    await sleep(2_000);
    const query = new URLSearchParams({
      siteId,
      from: startedAt - 3_600_000,
      to: Date.now() + 60_000,
    });
    seen = (await json(`/api/private/overview?${query}`)).views;
  } while (seen < views && Date.now() < deadline);
  assert.equal(seen, views, "Visits in the report");
  console.log(`the report shows ${views} visits`);
}

let replacedWorks = false;
try {
  base = start(replaced);
  await signIn();
  const { teams } = await json("/api/private/session");
  const { id: siteId } = await json("/api/private/admin/sites", {
    body: {
      teamId: teams[0].id,
      name: "Smoke",
      domain: DOMAIN,
      projectType: "web",
    },
  });
  await json("/api/private/admin/site-config", {
    body: {
      siteId,
      config: { siteDomain: DOMAIN, trackingStrength: "strong" },
    },
  });
  await pagesAndFiles(siteId);
  let socket = await watch(siteId);
  await visit(siteId, "/reported");
  await reportShows(siteId, 1);
  // Still on its way to the main database when the other container starts.
  await visit(siteId, "/on-its-way");
  socket.close();
  replacedWorks = true;

  base = start(image);
  // The same session: the secret is still there.
  const config = await json(`/api/private/admin/site-config?siteId=${siteId}`);
  assert.equal(config.trackingStrength, "strong", "Saved site setting");
  await pagesAndFiles(siteId);
  socket = await watch(siteId);
  await visit(siteId, "/after");
  await reportShows(siteId, 3);
  socket.close();
  console.log(`${image} works, also with the volume of ${replaced}`);
} catch (error) {
  console.error(error);
  compose(image, ["logs", "--no-color"], { stdio: "inherit" });
  // Otherwise nothing could be merged that repairs a broken main.
  if (replacedWorks || replaced === image) process.exitCode = 1;
  else
    console.log(
      `::warning::The upgrade was not checked, because ${replaced} itself does not work.`,
    );
} finally {
  compose(image, ["down", "--volumes", "--timeout=10"], { stdio: "inherit" });
}
