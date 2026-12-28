// Delivery queue: bounded memory batches and bounded retries of the original
// records. A 204 or an accepted Beacon means "handed off", not "counted".
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { api, body, type CaptureRecord, live, post, S } from "../kernel";
import "./hide";

declare const cfg: RuntimeConfig;

const { batch, wait, retries, max } = cfg.queue!;
let buffer: CaptureRecord[] = [];
let sending: CaptureRecord[] | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
// After a 413/422 the batch is retried one record at a time.
let solo = 0;

// Collector limits per request: `batch` records and 48 KiB of UTF-8 body
// (envelope + records + separators).
const bytes = (text: string) => new Blob([text]).size;
/** How many leading records fit one request (at least one; a record too
 * large on its own is left to the collector to reject). */
const fit = (list: CaptureRecord[]) => {
  let n = 0;
  // Each record adds its bytes and one separator; the first has none.
  let size = bytes(body([])) - 1;
  while (
    list[n] &&
    n < batch &&
    (size += bytes(JSON.stringify(list[n])) + 1) <= 49152
  )
    n++;
  return n || 1;
};

const arm = (run: () => void, ms: number) => {
  clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    run();
  }, ms);
};

function pump() {
  if (sending || S.mode_ != "active" || !buffer[0]) return;
  clearTimeout(timer);
  timer = undefined;
  send(buffer.splice(0, solo ? (solo--, 1) : fit(buffer)), 0, S.epoch_);
}

async function send(records: CaptureRecord[], tries: number, epoch: number) {
  sending = records;
  const response = await post(records);
  if (sending != records || !live(epoch)) return;
  sending = undefined;
  if (response === false) return pump();
  const status = response?.status || 0;
  if ((status == 413 || status == 422) && records[1]) {
    buffer.unshift(...records);
    solo = records.length;
  } else if ((!status || status == 429 || status == 503) && tries < retries) {
    // Never retry before a server delay, or keep a long-lived timer.
    const delay = +response?.headers.get("retry-after")! * 1e3 || 0;
    if (delay <= 6e4) {
      sending = records;
      return arm(
        () => send(records, tries + 1, epoch),
        Math.max(delay, 1e3 * 2 ** tries * (1 + Math.random())),
      );
    }
  }
  pump();
}

S.deliver_ = (record) => {
  if (buffer.push(record) + (sending?.length || 0) > max) {
    buffer.shift();
    if (solo) solo--;
  }
  // The hide drain takes every capture in order, with keepalive. Do not
  // start a separate pump as the capture phase reaches a batch boundary.
  if (S.hiding_) return;
  if (buffer.length >= batch) pump();
  // The first waiting record sets the deadline; later arrivals never move it.
  else if (!sending && !timer) arm(pump, wait);
};

api.flush = pump;

/** Forget the queue; return everything not yet acknowledged, in order. */
const drop = () => {
  const all = [...(sending || []), ...buffer.splice(0)];
  clearTimeout(timer);
  timer = sending = undefined;
  solo = 0;
  return all;
};
S.modes_.push((mode) => {
  if (mode != "active") drop();
});
// The hide drain runs after all capture hooks, in capture order. Send with
// keepalive. A pending fetch might have reached the collector; its immutable
// record IDs keep the resend safe.
//
// Browsers share one 64 KiB quota for keepalive bodies in flight and reject
// a request that would exceed it, so earlier hide requests still count. A
// record that can never fit a request is dropped. What does not fit the
// quota stays queued while the page lives (hidden) and is skipped at unload,
// where a later, smaller record may still fit.
let inflight = 0;
/** A refused batch goes again one by one, so that one record the collector
 * does not know, as after a rollback, cannot take the others along. */
const handOff = async (records: CaptureRecord[]) => {
  const epoch = S.epoch_;
  const response = await post(records);
  if (response && response.status == 422 && records[1])
    for (const record of records) if (live(epoch)) await post([record], true);
};
S.drain_ = (unload) => {
  if (S.mode_ != "active") return;
  const base = bytes(body([])) - 1; // see fit()
  let chunk: CaptureRecord[] = [];
  let size = base;
  const flush = () => {
    if (chunk[0]) {
      const sent = size;
      inflight += sent;
      void handOff(chunk).finally(() => (inflight -= sent));
    }
    chunk = [];
    size = base;
  };
  for (const record of drop()) {
    const length = bytes(JSON.stringify(record)) + 1;
    if (base + length > 49152) continue;
    if (chunk[batch - 1] || size + length > 49152) flush();
    if (inflight + size + length <= 65536) {
      chunk.push(record);
      size += length;
    } else if (!unload) buffer.push(record);
  }
  flush();
  if (buffer[0]) arm(pump, wait);
};
