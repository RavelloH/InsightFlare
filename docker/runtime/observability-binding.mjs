// Runs inside workerd, in the application's own isolate: what the application
// gets in place of a binding of Analytics Engine.
//
// workerd has such a binding too, but it makes an HTTP request of each data
// point, which costs half a millisecond of processor time, and a request to the
// application only ends after it. A call to another service gets lost, because
// the application does not wait for it. So the data points of a quarter of a
// second leave together, and the request that wrote the first one waits for
// that after its response.
//
// Nothing here may throw, wait or grow without limit: collection goes first.
import workers from "cloudflare-internal:workers";

const WAIT_MS = 250;
const TIMEOUT_MS = 5_000;
// Errors have room of their own, so that a flood cannot push them out.
const ROOM = { ordinary: 4_000_000, errors: 1_000_000 };

let lines = [];
const used = { ordinary: 0, errors: 0 };
const dropped = { ordinary: 0, errors: 0 };
// Both with a time limit, for a request that ended before it was done.
let collectingUntil = 0;
let sendingUntil = 0;

async function send(service) {
  await scheduler.wait(WAIT_MS);
  // One at a time: what waits for a slow service counts for the limits above.
  while (Date.now() < sendingUntil) await scheduler.wait(WAIT_MS / 5);
  collectingUntil = 0;
  if (lines.length === 0) return;
  sendingUntil = Date.now() + TIMEOUT_MS + 1_000;
  const batch = lines;
  const lost = { ...dropped };
  lines = [];
  for (const kind of ["ordinary", "errors"]) used[kind] = dropped[kind] = 0;
  const count = { ordinary: 0, errors: 0 };
  for (const { kind } of batch) count[kind] += 1;
  try {
    const response = await service.fetch("http://observability/points", {
      method: "POST",
      headers: { "x-dropped": `${lost.ordinary},${lost.errors}` },
      body: batch.map(({ line }) => line).join("\n"),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await response.arrayBuffer();
    if (!response.ok) throw new Error(String(response.status));
  } catch {
    // The service says so in the log. Keeping them would only fill the memory.
    for (const kind of ["ordinary", "errors"])
      dropped[kind] += count[kind] + lost[kind];
  }
  sendingUntil = 0;
}

const isError = (dataset, { blobs }) =>
  dataset === "invocations" && (blobs[5] === "failure" || blobs[11] !== "");

export default function makeBinding({ dataset, service }) {
  return {
    writeDataPoint(point) {
      try {
        const kind = isError(dataset, point) ? "errors" : "ordinary";
        const line = JSON.stringify([dataset, Date.now(), point]);
        if (used[kind] + line.length > ROOM[kind]) {
          dropped[kind] += 1;
        } else {
          used[kind] += line.length;
          lines.push({ kind, line });
        }
        // Somebody is about to take it along.
        if (Date.now() < collectingUntil) return;
        workers.waitUntil(send(service));
        collectingUntil = Date.now() + WAIT_MS + TIMEOUT_MS + 2_000;
      } catch {
        // Nobody to wait for it here: the next data point takes this one along.
      }
    },
    /** For src/lib/edge/analytics-engine/local-store.ts. */
    readLocalStore(path, init) {
      return service.fetch(new URL(path, "http://observability"), init);
    },
  };
}
