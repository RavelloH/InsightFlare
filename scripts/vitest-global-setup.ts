const REGENERATION_KEY = Symbol.for(
  "insightflare.vitest.regenerateAppMessages",
);

const globalStore = globalThis as Record<symbol, Promise<void> | undefined>;

export default async function setup(): Promise<void> {
  globalStore[REGENERATION_KEY] ??= import("./i18n-check/prune.ts")
    .then(({ regenerateAppMessages }) => regenerateAppMessages())
    .catch((error: unknown) => {
      globalStore[REGENERATION_KEY] = undefined;
      throw error;
    });
  await globalStore[REGENERATION_KEY];
}
