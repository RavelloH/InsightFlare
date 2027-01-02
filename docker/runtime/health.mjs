// Container health check: the application answers, both kinds of database
// threads do their work and the volume has room. On a full disk, collection
// still answers that all is well while the visits are lost.
import { statfsSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";

import { runDirectory } from "./volume.mjs";

const answers = (options) =>
  new Promise((resolve) => {
    http
      .get({ ...options, timeout: 8_000 }, (response) => {
        response.resume();
        resolve(response.statusCode === 200);
      })
      .on("timeout", function () {
        this.destroy();
      })
      .on("error", () => resolve(false));
  });

const checks = await Promise.all([
  answers({
    host: "127.0.0.1",
    port: Number(process.env.PORT || 8787),
    path: "/healthz",
  }),
  answers({
    socketPath: path.join(runDirectory(), "sqlite.sock"),
    path: "/health",
  }),
]);
const { bavail, bsize } = statfsSync(
  process.env.INSIGHTFLARE_DATA_DIR || "/data",
);
const free = Math.floor((bavail * bsize) / 2 ** 20);
if (free < 100) console.error(`Only ${free} MB are free on the volume.`);
process.exit(checks.every(Boolean) && free >= 100 ? 0 : 1);
