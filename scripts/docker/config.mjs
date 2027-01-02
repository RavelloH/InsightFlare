// Writes the workerd configuration for a built application (dist/).
//
// The native format is needed because a wrangler.json cannot point the D1
// binding at another service. Everything but the database uses what workerd
// brings: Durable Objects, KV, cron triggers, static assets and the Cache API.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Settings of the application that an operator may set. Values stay in the
// environment: the configuration only names them.
const PASSED_ON = [
  "MAIN_SECRET",
  "DAILY_SALT_SECRET",
  "BOOTSTRAP_ADMIN_PASSWORD",
  "DISABLE_CRON_TASKS",
  "DISABLE_AUTOMATIC_ISSUE_FEEDBACK",
  "DISABLE_PERFORMANCE_REPORTING",
  "INSIGHTFLARE_AE_ACCOUNT_ID",
  "INSIGHTFLARE_AE_API_TOKEN",
  "INSIGHTFLARE_ANALYTICS_ENGINE_DISABLED",
  "INSIGHTFLARE_LOGIN_TURNSTILE_DISABLED",
  "INSIGHTFLARE_NOTIFICATION_CHANNELS",
  "CANIUSE_API_BASE_URL",
  "EXCHANGE_RATE_API_BASE_URL",
  "GEO_LOCALE_API_BASE_URL",
  "MAP_RELAY_BASE_URL",
  "PARQUET_WASM_URL",
  "SCRIPT_CACHE_TTL_SECONDS",
  "SESSION_WINDOW_MINUTES",
  "SITE_META_API_BASE_URL",
];

// The tests pretend that every visitor is here, as `wrangler dev` does.
const E2E_PLACE = {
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
const list = (items) => `[${items.join(",\n    ")}]`;

function files(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(directory, path.join(entry.parentPath, entry.name)),
    );
}

// A host without IPv6 cannot open the socket that serves both versions.
const everyAddress = () => (existsSync("/proc/net/if_inet6") ? "*" : "0.0.0.0");

/**
 * @param {{
 *   application: string, data: string, run: string, port: number,
 *   env: NodeJS.ProcessEnv, extraNames?: string[], e2e?: boolean,
 * }} options
 * @returns {string} the path of the configuration
 */
export function writeConfig(options) {
  const { application, data, run, port, env } = options;
  const server = path.join(application, "server");
  const client = path.join(application, "client");
  const wrangler = JSON.parse(
    readFileSync(path.join(server, "wrangler.json"), "utf8"),
  );
  for (const name of ["objects", "kv", "cache", "archive"])
    mkdirSync(path.join(data, name), { recursive: true });

  const main = path.normalize(wrangler.main);
  const modules = files(server)
    .filter((name) => /\.(?:js|mjs|wasm)$/.test(name))
    // The first module is the entry point.
    .sort((a, b) => Number(b === main) - Number(a === main))
    .map(
      (name) =>
        `(name=${q(name)},${name.endsWith(".wasm") ? "wasm" : "esModule"}=embed ${q(path.join(server, name))})`,
    );
  const names = [...PASSED_ON, ...(options.extraNames ?? [])].filter(
    (name) => env[name] !== undefined,
  );
  const variables = [
    ...Object.entries(wrangler.vars ?? {})
      .filter(([name]) => !names.includes(name))
      .map(([name, value]) => `(name=${q(name)},text=${q(String(value))})`),
    ...names.map((name) => `(name=${q(name)},fromEnvironment=${q(name)})`),
  ];
  const objects = wrangler.durable_objects.bindings;
  const kv = wrangler.kv_namespaces.map(({ binding }) => binding);
  const headersFile = path.join(client, "_headers");
  const assets = {
    ...(existsSync(headersFile)
      ? { headers: readFileSync(headersFile, "utf8") }
      : {}),
  };
  const compatibility = `compatibilityDate=${q(wrangler.compatibility_date)}`;
  // For workerd's own modules, which ask for RPC.
  const builtIn = `compatibilityDate="2026-03-01"`;
  const front = fileURLToPath(new URL("front.mjs", import.meta.url));

  const text = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services=${list([
    `(name="front",worker = .front)`,
    `(name="assets",assets=(path=${q(client)},config=${q(JSON.stringify(assets))},userWorker="app"))`,
    `(name="app",worker = .app)`,
    `(name="kv",worker = .kv)`,
    `(name="cron",worker = .cron)`,
    `(name="cache",cache=(path=${q(path.join(data, "cache"))}))`,
    `(name="objects",disk=(path=${q(path.join(data, "objects"))},writable=true))`,
    `(name="kv-data",disk=(path=${q(path.join(data, "kv"))},writable=true))`,
    `(name="database",external=(address=${q(`unix:${path.join(run, "sqlite.sock")}`)},http=()))`,
    `(name="internet",network=(allow=${env.INSIGHTFLARE_ALLOW_PRIVATE_NETWORK === "1" ? `["public","private"]` : `["public"]`},tlsOptions=(trustBrowserCas=true)))`,
    ...(options.e2e
      ? [
          `(name="archive",worker = .archive)`,
          `(name="archive-data",disk=(path=${q(path.join(data, "archive"))},writable=true))`,
          `(name="archive-objects",bucket=(path="r2",localDisk="archive-data"))`,
          `(name="metrics",worker = .metrics)`,
        ]
      : []),
  ])},
  sockets=[(name="http",address=${q(`${everyAddress()}:${port}`)},http=(),service="front")],
  logging=(structuredLogging=true)
);

const front :Workerd.Worker = (
  ${builtIn},
  modules=[(name="front.mjs",esModule=embed ${q(front)})],
  bindings=[
    (name="APP",service="assets"),
    (name="PLACE",json=${q(q(options.e2e ? E2E_PLACE : {}))}),
    (name="TRUST_PROXY",text=${q(env.INSIGHTFLARE_TRUST_PROXY ?? "0")}),
    (name="CLIENT_IP_HEADER",text=${q(env.INSIGHTFLARE_CLIENT_IP_HEADER || "x-forwarded-for")})
  ]
);

const app :Workerd.Worker = (
  ${compatibility},
  compatibilityFlags=${q(wrangler.compatibility_flags)},
  modules=${list(modules)},
  durableObjectNamespaces=${list(
    objects.map(
      ({ class_name: name }) =>
        `(className=${q(name)},uniqueKey=${q(`insightflare-${name}`)},enableSql=true)`,
    ),
  )},
  durableObjectStorage=(localDisk="objects"),
  cacheApiOutbound="cache",
  bindings=${list([
    ...objects.map(
      ({ name, class_name: className }) =>
        `(name=${q(name)},durableObjectNamespace=${q(className)})`,
    ),
    ...kv.map(
      (name) =>
        `(name=${q(name)},kvNamespace=(name="kv",props=(json=${q(q({ namespace: name }))})))`,
    ),
    `(name="DB",wrapped=(moduleName="cloudflare-internal:d1-api",innerBindings=[(name="fetcher",service="database")]))`,
    ...(options.e2e
      ? [
          `(name="ARCHIVE_BUCKET",r2Bucket=(name="archive",props=(json=${q(q({ bucket: "archive" }))})))`,
          ...(wrangler.analytics_engine_datasets ?? []).map(
            ({ binding }) => `(name=${q(binding)},service="metrics")`,
          ),
        ]
      : []),
    ...variables,
  ])}
);

const kv :Workerd.Worker = (
  ${builtIn},
  modules=[(name="kv.js",bundled="/workerd/kv.js")],
  durableObjectNamespaces=[(className="KVNamespace",uniqueKey="insightflare-kv",enableSql=true)],
  durableObjectStorage=(localDisk="kv-data"),
  bindings=[(name="SHARD",durableObjectNamespace="KVNamespace"),(name="BLOBS",service="kv-data")]
);

const cron :Workerd.Worker = (
  ${builtIn},
  compatibilityFlags=["service_binding_extra_handlers"],
  modules=[(name="cron.js",bundled="/workerd/cron.js")],
  durableObjectNamespaces=[(className="Schedule",uniqueKey="insightflare-cron",enableSql=true)],
  durableObjectStorage=(localDisk="objects"),
  bindings=[
    (name="SCHEDULE",durableObjectNamespace="Schedule"),
    (name="CRONS",json=${q(q({ app: wrangler.triggers?.crons ?? [] }))}),
    (name="app",service="app")
  ]
);
${
  options.e2e
    ? `
const archive :Workerd.Worker = (
  ${builtIn},
  modules=[(name="r2.js",bundled="/workerd/r2.js")],
  bindings=[(name="BLOBS",service="archive-objects")]
);

const metrics :Workerd.Worker = (
  ${builtIn},
  modules=[(name="e2e-stand-ins.mjs",esModule=embed ${q(fileURLToPath(new URL("e2e-stand-ins.mjs", import.meta.url)))})]
);
`
    : ""
}`;
  const file = path.join(run, "config.capnp");
  writeFileSync(file, text);
  return file;
}
