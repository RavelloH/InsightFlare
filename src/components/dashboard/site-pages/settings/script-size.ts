import { useEffect, useState } from "react";
import { DEFAULT_FILE_DOWNLOADS } from "@insightflare/sdk-config/file-download";
import type { TrackerFeature } from "@insightflare/sdk-config/plugins";
import { TRACKER_FEATURES } from "@insightflare/sdk-config/plugins";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import type { TrackerBuildPlan } from "@insightflare/sdk-config/settings";
import { DEFAULT_QUEUE } from "@insightflare/sdk-config/settings";
import { DEFAULT_SITE_SEARCH } from "@insightflare/sdk-config/site-search";

export interface ScriptSizes {
  /** Bytes before compression. */
  raw: number;
  /** Bytes after gzip. */
  compressed: number;
  /** What each plugin adds to, or saves from, the compressed script. */
  plugins: Record<TrackerFeature, number>;
}

/** Settings the assembler insists on, for plugins that are still off. */
const REQUIRED_CONFIG = {
  queue: {
    batch: DEFAULT_QUEUE.batch,
    wait: DEFAULT_QUEUE.waitMs,
    retries: DEFAULT_QUEUE.retries,
    max: DEFAULT_QUEUE.max,
  },
  deferred: { max: 100, ttl: 1_800_000 },
  fileDownloads: DEFAULT_FILE_DOWNLOADS,
  notFound: ["/404"],
  siteSearch: DEFAULT_SITE_SEARCH,
} satisfies Partial<RuntimeConfig>;

/** Stand-ins as long, and as hard to compress, as the values really sent. */
function sampleIdentity() {
  const siteId = "3f0c9a52-7be1-4d86-a2f4-91c5d07e6b38";
  const signature = Array.from({ length: 32 }, (_, i) =>
    String.fromCharCode((i * i * 37 + i * 101 + 59) % 256),
  ).join("");
  const token = [
    JSON.stringify({ alg: "HS256", typ: "JWT", kid: "sample" }),
    JSON.stringify({
      aud: "sample",
      siteId,
      ip: "203.0.113.42",
      iat: 1_800_000_000,
      exp: 1_800_086_400,
    }),
    signature,
  ].map((part) => btoa(part));
  return { site: siteId, token: token.join("."), policy: "9b41e07d5ac2f836" };
}

async function gzipSize(bytes: Uint8Array<ArrayBuffer>) {
  const gzip = new CompressionStream("gzip");
  const writer = gzip.writable.getWriter();
  const written = Promise.all([writer.write(bytes), writer.close()]);
  const reader = gzip.readable.getReader();
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
  }
  await written;
  return size;
}

/** Assemble the script as the Worker does, and compress it. Compressed sizes
 * don't add up, so each plugin is measured with and without it. */
export async function measureScript(
  plan: TrackerBuildPlan,
): Promise<ScriptSizes> {
  // Only this page needs the plugin code, so it is loaded on demand.
  const [{ assembleTracker }, { TRACKER_FRAGMENTS }] = await Promise.all([
    import("@insightflare/sdk-browser/assemble"),
    import("@insightflare/sdk-browser/fragments.generated"),
  ]);
  const identity = sampleIdentity();
  const encode = (features: readonly TrackerFeature[]) => {
    // Settings of plugins that are left out must be left out too.
    const required = Object.entries(REQUIRED_CONFIG).map(([name, fallback]) => [
      name,
      features.includes(name as TrackerFeature)
        ? (plan.config[name as keyof typeof REQUIRED_CONFIG] ?? fallback)
        : undefined,
    ]);
    const config: RuntimeConfig = {
      ...plan.config,
      ...Object.fromEntries(required),
      ...identity,
    };
    return new TextEncoder().encode(
      assembleTracker(TRACKER_FRAGMENTS, features, config),
    );
  };
  const script = encode(plan.features);
  const compressed = await gzipSize(script);
  const plugins = await Promise.all(
    TRACKER_FEATURES.map(async (feature) => {
      const selected = plan.features.includes(feature);
      const other = await gzipSize(
        encode(
          selected
            ? plan.features.filter((name) => name !== feature)
            : [...plan.features, feature],
        ),
      );
      return [feature, Math.abs(compressed - other)] as const;
    }),
  );
  return {
    raw: script.length,
    compressed,
    plugins: Object.fromEntries(plugins) as ScriptSizes["plugins"],
  };
}

/** Undefined until measured, or if the browser can't measure it. */
export function useScriptSizes(plan: TrackerBuildPlan) {
  const [sizes, setSizes] = useState<ScriptSizes>();
  const key = JSON.stringify(plan);
  useEffect(() => {
    let current = true;
    measureScript(JSON.parse(key) as TrackerBuildPlan)
      .catch(() => undefined)
      .then((next) => {
        if (current) setSizes(next);
      });
    return () => {
      current = false;
    };
  }, [key]);
  return sizes;
}

export function formatScriptSize(bytes: number | undefined) {
  if (bytes === undefined) return "—";
  return bytes < 1000 ? `${bytes} B` : `${(bytes / 1000).toFixed(1)} KB`;
}
