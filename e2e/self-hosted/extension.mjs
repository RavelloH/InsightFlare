// What the E2E tests add to the self-hosted image: the settings of the test
// run, and stand-ins for what the image does not have. The local Cloudflare
// runtime pretends the same, so that the tests behind these gaps can run.
//
// scripts/e2e.ts mounts this directory into the container. The image itself
// holds none of it, so that nothing here can act outside of a test.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Every visitor is here, as with `wrangler dev`.
const PLACE = {
  asn: 395747,
  asOrganization: "E2E Network",
  city: "Austin",
  colo: "DFW",
  continent: "NA",
  country: "US",
  latitude: "30.27130",
  longitude: "-97.74260",
  region: "Texas",
  regionCode: "TX",
  timezone: "America/Chicago",
};

const q = JSON.stringify;
const metrics = fileURLToPath(new URL("metrics.mjs", import.meta.url));

/** See writeConfig() in docker/runtime/config.mjs. */
export default function extend({ data, env, wrangler }) {
  const archive = path.join(data, "archive");
  mkdirSync(archive, { recursive: true });
  return {
    place: PLACE,
    names: Object.keys(env).filter((name) =>
      /^INSIGHTFLARE_E2E(?:_|$)/.test(name),
    ),
    services: [
      `(name="archive",worker = .archive)`,
      `(name="archive-data",disk=(path=${q(archive)},writable=true))`,
      `(name="archive-objects",bucket=(path="r2",localDisk="archive-data"))`,
      `(name="metrics",worker = .metrics)`,
    ],
    bindings: [
      `(name="ARCHIVE_BUCKET",r2Bucket=(name="archive",props=(json=${q(q({ bucket: "archive" }))})))`,
      ...(wrangler.analytics_engine_datasets ?? []).map(
        ({ binding }) => `(name=${q(binding)},service="metrics")`,
      ),
    ],
    workers: `
const archive :Workerd.Worker = (
  compatibilityDate="2026-03-01",
  modules=[(name="r2.js",bundled="/workerd/r2.js")],
  bindings=[(name="BLOBS",service="archive-objects")]
);

const metrics :Workerd.Worker = (
  compatibilityDate="2026-03-01",
  modules=[(name="metrics.mjs",esModule=embed ${q(metrics)})]
);
`,
  };
}
