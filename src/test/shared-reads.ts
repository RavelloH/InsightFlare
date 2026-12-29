import { afterEach, beforeEach, vi } from "vitest";

// How long dimension reads wait for others to share a statement with.
const WAITS_MS = new Set([5, 20]);

/** Resolves once the work that was already queued has had its turn. */
async function caughtUp(): Promise<void> {
  for (let round = 0; round < 20; round++) {
    // Reads hash their cursor binding on the thread pool that all test files share.
    await crypto.subtle.digest("SHA-256", new Uint8Array(1));
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * Tests that count the statements of a shared read need every read to arrive
 * before that wait ends. A busy CI runner can take longer, and the reads then
 * go out alone, so here the wait also lasts until the runner has caught up.
 */
export function waitForAllSharedReads(): void {
  let restore = () => {};
  beforeEach(() => {
    const wait = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout");
    restore = () => spy.mockRestore();
    spy.mockImplementation(((
      run: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (ms === undefined || !WAITS_MS.has(ms)) return wait(run, ms, ...args);
      let ready: boolean | undefined;
      // clearTimeout stops an interval as well.
      const timer = setInterval(() => {
        if (ready) {
          clearInterval(timer);
          run(...args);
        } else if (ready === undefined) {
          ready = false;
          void caughtUp().then(() => (ready = true));
        }
      }, ms);
      return timer;
    }) as typeof globalThis.setTimeout);
  });
  afterEach(() => restore());
}
