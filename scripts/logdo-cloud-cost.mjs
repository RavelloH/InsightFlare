// Explicit, bounded cloud experiment. Creates and deletes ONLY uniquely named
// temporary Worker/D1 resources. No production binding or Analytics Engine.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { build } from "esbuild";

if (
  !process.argv.includes("--remote") &&
  !process.argv.includes("--build-only")
) {
  throw new Error("Use --build-only or explicitly opt in with --remote");
}
const root = process.cwd();
const id = randomBytes(6).toString("hex");
const name = "if-logdo-cost-" + id;
const token = randomBytes(32).toString("hex");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), name + "-"));
const configPath = path.join(dir, "wrangler.json");
const entry = path.join(dir, "worker.mjs");
const wrangler = path.join(root, "node_modules/wrangler/bin/wrangler.js");
const cases = [
  ["single", 1, 0],
  ["burst", 16, 0],
  ["mixed", 12, 3],
];
const sites = cases.flatMap(([kind]) => ["v1-" + kind, "v2-" + kind]);
const config = {
  name,
  main: "worker.mjs",
  compatibility_date: "2026-03-01",
  compatibility_flags: ["nodejs_compat"],
  workers_dev: true,
  preview_urls: false,
  durable_objects: {
    bindings: [{ name: "INGEST_DO", class_name: "CostProbe" }],
  },
  migrations: [{ tag: "v1", new_sqlite_classes: ["CostProbe"] }],
  vars: {
    INGEST_ENGINE: "v2",
    INGEST_ENGINE_V2_SITES: sites.filter((s) => s.startsWith("v2")).join(","),
    DAILY_SALT_SECRET: "isolated-test-only",
    SESSION_WINDOW_MINUTES: "30",
    INSIGHTFLARE_E2E: "1",
  },
};
const saveConfig = () => fs.writeFileSync(configPath, JSON.stringify(config));
function cli(args, { allowFailure = false } = {}) {
  const result = spawnSync(
    process.execPath,
    [wrangler, ...args, "--config", configPath],
    {
      cwd: root,
      encoding: "utf8",
      timeout: 100_000,
      windowsHide: true,
      env: { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" },
    },
  );
  const output = (result.stdout ?? "") + "\n" + (result.stderr ?? "");
  if (result.status !== 0 && !allowFailure)
    throw new Error(
      "Wrangler " +
        args.slice(0, 2).join(" ") +
        " failed: " +
        output.slice(-2000),
    );
  return { ok: result.status === 0, output, stdout: result.stdout ?? "" };
}
let dbCreated = false,
  deployAttempted = false,
  url;
const activeSites = new Set();
const runFile = path.join(root, ".tmp", "logdo-cloud-cost-resource.json");
fs.mkdirSync(path.dirname(runFile), { recursive: true });
const request = async (site, body) => {
  const res = await fetch(url + "/", {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify({ site, ...body }),
    signal: AbortSignal.timeout(90_000),
  });
  const raw = await res.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    const title = raw.match(/<title>([^<]+)<\/title>/i)?.[1] ?? "";
    const code =
      raw.match(/(?:error code|Error)\s*[:#]?\s*(\d{3,4})/i)?.[0] ?? "";
    throw new Error(
      `Probe ${site}/${body.mode}: HTTP ${res.status}; non-JSON; ${title} ${code}; cf-ray=${res.headers.get("cf-ray") ?? "unknown"}`,
    );
  }
  if (!res.ok)
    throw new Error(
      `Probe ${site}/${body.mode}: HTTP ${res.status}: ` + JSON.stringify(data),
    );
  return data;
};
const fields = [
  "doSqlRowsRead",
  "doSqlRowsWritten",
  "doSqlStatements",
  "doAlarmGets",
  "doAlarmSets",
  "doAlarmDeletes",
  "d1RowsRead",
  "d1RowsWritten",
  "d1Statements",
  "d1FinishedStatements",
  "d1UnobservedStatements",
  "d1SettledOperations",
];
function summarize(records) {
  const result = Object.fromEntries(fields.map((k) => [k, 0]));
  const coverage = {};
  for (const record of records) {
    const p = record.performance;
    for (const k of fields) result[k] += p[k] ?? 0;
    for (const k of [
      "doSqlRowsReadCoverage",
      "doSqlRowsWrittenCoverage",
      "d1RowsReadCoverage",
      "d1RowsWrittenCoverage",
    ]) {
      if (p[k] && p[k] !== "complete") coverage[k] = (coverage[k] ?? 0) + 1;
    }
    assert.equal(p.failedStatements ?? 0, 0);
  }
  return { ...result, invocations: records.length, coverage };
}
try {
  saveConfig();
  // The probe-only hook consumes the already emitted invocation record.
  // It adds no storage operations and is never included in production builds.
  await build({
    stdin: {
      contents: `
      import { AsyncLocalStorage } from "node:async_hooks";
      import { IngestDurableObject } from "@/lib/edge/ingest/durable-object";
      const scope=new AsyncLocalStorage();
      globalThis.__logdoCostProbe=(record)=>scope.getStore()?.push(record);
      const sites=${JSON.stringify(sites)};
      const reply=(value,status=200)=>Response.json(value,{status});
      export class CostProbe extends IngestDurableObject{
        constructor(state,env){super(state,env);this.probeState=state;this.alarmRecords=[];}
        async alarm(info){
          const records=[];
          try{await scope.run(records,()=>super.alarm(info));}
          finally{this.alarmRecords.push(...records);}
        }
        async fetch(req){
          const input=await req.json();
          const site=this.probeState.id.name;
          if(input.mode==="cleanup"){
            await this.probeState.storage.deleteAll();
            await this.probeState.storage.deleteAlarm();
            return reply({ok:true});
          }
          const records=[];
          const call=async(path,init)=>{
            const response=await scope.run(records,()=>super.fetch(new Request("https://probe.internal"+path,init)));
            const body=await response.text();
            if(response.status>=400)throw new Error(path+" "+response.status+" "+body);
            return {status:response.status,body};
          };
          if(input.mode==="warm"){
            const response=await call("/diagnostic");
            return reply({diagnostic:JSON.parse(response.body),records,alarms:this.alarmRecords.splice(0)});
          }
          if(input.mode==="flush"){
            await call("/flush?force=1",{method:"POST"});
            return reply({records,alarms:this.alarmRecords.splice(0)});
          }
          if(input.mode!=="ingest"||!Number.isInteger(input.count)||input.count<1||input.count>4||!Number.isInteger(input.offset)||input.offset<0||input.offset+input.count>16||![0,3].includes(input.events))
            return reply({error:"invalid workload"},400);
          const ingest=async(kind,visitId,visitorId,at,extra={})=>{
            const result=await call("/ingest",{method:"POST",body:JSON.stringify({
              client:{kind,siteId:site,visitId,visitorId,timestamp:at,startedAt:at,hostname:"example.com",pathname:"/page",...extra},
              request:{method:"POST",url:"https://example.com",headers:{"user-agent":"Mozilla/5.0"},body:"",receivedAt:at,cf:{country:"JP"}},
              trace:{id:kind+"-"+visitId+"-"+at,source:"test",acceptedAt:at}
            })});
            if(result.status!==202||result.body!=="ok")throw new Error("Unexpected ingest "+JSON.stringify(result));
          };
          for(let i=input.offset;i<input.offset+input.count;i++){
            const visitId=site+"-visit-"+i,visitorId=site+"-visitor-"+i,at=Date.now();
            await ingest("pageview",visitId,visitorId,at);
            for(let j=0;j<input.events;j++)
              await ingest("custom_event",visitId,visitorId,at,{eventId:visitId+"-event-"+j,eventName:"click",eventData:{button:"buy"}});
            await ingest("leave",visitId,visitorId,at,{durationMs:0});
          }
          return reply({records,alarms:this.alarmRecords.splice(0)});
        }
      }
      export default {async fetch(req,env){
        if(req.headers.get("authorization")!=="Bearer "+env.PROBE_TOKEN)return new Response("Unauthorized",{status:401});
        if(req.method!=="POST")return new Response("Method not allowed",{status:405});
        const input=await req.json();
        if(!sites.includes(input.site))return reply({error:"invalid site"},400);
        if(input.mode==="health")return reply({ready:true});
        if(input.mode==="verify")return reply(await env.DB.prepare("SELECT (SELECT count(*) FROM visits WHERE site_pk=(SELECT site_pk FROM site_identities WHERE site_id=?)) AS pv,(SELECT count(*) FROM custom_events WHERE site_pk=(SELECT site_pk FROM site_identities WHERE site_id=?)) AS events").bind(input.site,input.site).first());
        try{return await env.INGEST_DO.get(env.INGEST_DO.idFromName(input.site)).fetch(new Request("https://probe.internal/run",{method:"POST",body:JSON.stringify(input)}));}
        catch(error){return reply({error:String(error)},500);}
      }};
    `,
      resolveDir: root,
      loader: "ts",
    },
    outfile: entry,
    bundle: true,
    format: "esm",
    platform: "neutral",
    conditions: ["workerd", "worker", "import"],
    external: ["cloudflare:*", "node:*"],
    tsconfig: path.join(root, "tsconfig.json"),
    logLevel: "warning",
    plugins: [
      {
        name: "probe-only-metrics",
        setup(b) {
          b.onLoad({ filter: /[\\/]observability[\\/]logger\.ts$/ }, (args) => {
            const code = fs.readFileSync(args.path, "utf8"),
              needle = "consoleFor(emitted)(emitted);";
            assert.equal(code.split(needle).length, 2);
            return {
              contents: code.replace(
                needle,
                needle + "\n(globalThis as any).__logdoCostProbe?.(emitted);",
              ),
              loader: "ts",
              resolveDir: path.dirname(args.path),
            };
          });
        },
      },
    ],
  });
  if (process.argv.includes("--build-only")) {
    console.log("LOGDO_CLOUD_COST_BUILD_PASS");
  } else {
    // Unique database name; never repurpose or delete the existing test DB.
    fs.writeFileSync(runFile, JSON.stringify({ name, configPath, dir }));
    console.log("LOGDO_CLOUD_COST_STARTED", name);
    cli(["d1", "create", name, "--location", "apac", "--update-config=false"]);
    dbCreated = true;
    const dbs = JSON.parse(cli(["d1", "list", "--json"]).stdout);
    const db = dbs.find((d) => d.name === name);
    assert.ok(db?.uuid, "New isolated database not found");
    config.d1_databases = [
      { binding: "DB", database_name: name, database_id: db.uuid },
    ];
    saveConfig();
    cli([
      "d1",
      "execute",
      name,
      "--remote",
      "--file",
      path.join(root, "docs/schema.sql"),
      "--yes",
    ]);
    cli([
      "d1",
      "execute",
      name,
      "--remote",
      "--command",
      "INSERT INTO site_identities(site_pk,site_id) VALUES " +
        sites.map((s, i) => "(" + (i + 1) + ",'" + s + "')").join(","),
      "--yes",
    ]);
    const secrets = path.join(dir, "secrets.json");
    fs.writeFileSync(secrets, JSON.stringify({ PROBE_TOKEN: token }));
    deployAttempted = true;
    const deployment = cli([
      "deploy",
      "--secrets-file",
      secrets,
      "--no-autoconfig",
    ]);
    const match = deployment.output.match(
      /https:\/\/[a-z0-9.-]+\.workers\.dev\b/i,
    );
    assert.ok(match, "Could not find isolated workers.dev URL");
    url = match[0];
    assert.ok(
      new URL(url).hostname.startsWith(name + "."),
      "Unexpected probe hostname",
    );
    console.log("LOGDO_CLOUD_COST_DEPLOYED", name);
    // Publishing a new workers.dev route is asynchronous. Require a stable
    // authenticated response before sending any non-idempotent workload.
    await delay(20_000);
    let stable = 0;
    for (let attempt = 0; attempt < 20 && stable < 5; attempt++) {
      try {
        assert.deepEqual(await request(sites[0], { mode: "health" }), {
          ready: true,
        });
        stable++;
      } catch (error) {
        stable = 0;
        console.warn("LOGDO_CLOUD_ROUTE_NOT_READY", String(error));
      }
      if (stable < 5) await delay(2_000);
    }
    assert.equal(stable, 5, "Temporary workers.dev route did not stabilize");
    console.log("LOGDO_CLOUD_ROUTE_READY", name);
    let failures = 0;
    for (const [kind, count, events] of cases) {
      for (const version of ["v1", "v2"]) {
        const site = version + "-" + kind;
        activeSites.add(site);
        try {
          const warm = await request(site, { mode: "warm" }).catch(
            async (error) => {
              console.warn("LOGDO_CLOUD_WARM_RETRY", site, String(error));
              return request(site, { mode: "warm" });
            },
          );
          if (version === "v2")
            assert.equal(warm.diagnostic.logdo?.engine, "v2");
          else assert.notEqual(warm.diagnostic.logdo?.engine, "v2");
          const ingress = [],
            alarms = [];
          for (let offset = 0; offset < count; offset += 4) {
            const res = await request(site, {
              mode: "ingest",
              offset,
              count: Math.min(4, count - offset),
              events,
            });
            ingress.push(...res.records);
            alarms.push(...res.alarms);
          }
          // V1's forced maintenance is bounded (custom events in small
          // batches), unlike the V2 force-drain helper. Count every flush
          // until the SAME business completion criterion is satisfied.
          const flushRecords = [];
          let row;
          for (let round = 0; round < 8; round++) {
            const flush = await request(site, { mode: "flush" });
            assert.equal(
              flush.records.length,
              1,
              "Missing flush invocation measurement",
            );
            flushRecords.push(...flush.records);
            alarms.push(...flush.alarms);
            row = await request(site, { mode: "verify" });
            if (row.pv === count && row.events === count * events) break;
          }
          assert.equal(
            ingress.length,
            count * (events + 2),
            "Missing ingest invocation measurements",
          );
          assert.deepEqual(row, { pv: count, events: count * events });
          const sum = summarize([...ingress, ...flushRecords, ...alarms]);
          console.log(
            "LOGDO_CLOUD_COST",
            JSON.stringify({
              site,
              count,
              events,
              warm: summarize(warm.records),
              ingress: summarize(ingress),
              flush: summarize(flushRecords),
              observedAlarms: alarms.length,
              total: sum,
              verified: row,
            }),
          );
          await request(site, { mode: "cleanup" });
          activeSites.delete(site);
        } catch (error) {
          failures++;
          console.error("LOGDO_CLOUD_CASE_FAILED", site, String(error));
        }
      }
    }
    if (failures) throw new Error(`${failures} cloud cost cases failed`);
  }
} finally {
  if (url) {
    for (const site of activeSites) {
      try {
        await request(site, { mode: "cleanup" });
      } catch {
        console.warn("Probe DO cleanup not confirmed", site);
      }
    }
  }
  if (deployAttempted) {
    const result = cli(["delete", name, "--force"], { allowFailure: true });
    console.log("LOGDO_CLOUD_WORKER_CLEANUP", name, result.ok);
  }
  if (dbCreated) {
    const result = cli(["d1", "delete", name, "--skip-confirmation"], {
      allowFailure: true,
    });
    console.log("LOGDO_CLOUD_DB_CLEANUP", name, result.ok);
    const list = cli(["d1", "list", "--json"], { allowFailure: true });
    if (list.ok)
      console.log(
        "LOGDO_CLOUD_DB_ABSENT",
        !JSON.parse(list.stdout).some((d) => d.name === name),
      );
  }
  fs.rmSync(dir, { recursive: true, force: true });
}
