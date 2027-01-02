// Container health check: the application answers and both kinds of database
// threads do their work.
import http from "node:http";
import os from "node:os";
import path from "node:path";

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

const run =
  process.env.INSIGHTFLARE_RUN_DIR || path.join(os.tmpdir(), "insightflare");
const checks = await Promise.all([
  answers({
    host: "127.0.0.1",
    port: Number(process.env.PORT || 8787),
    path: "/healthz",
  }),
  answers({ socketPath: path.join(run, "sqlite.sock"), path: "/health" }),
]);
process.exit(checks.every(Boolean) ? 0 : 1);
