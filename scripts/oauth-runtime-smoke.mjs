import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";

import { build } from "esbuild";

const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = require(
  require.resolve("miniflare", {
    paths: [dirname(require.resolve("wrangler"))],
  }),
);
const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
import {exchange} from "./src/lib/oauth/core";
import {OAuthStore} from "./src/lib/oauth/store";
import {createDatabaseRuntime} from "./src/lib/db/d1-runtime";
export default {async fetch(request,env){
const db=createDatabaseRuntime(env.DB);
const store=new OAuthStore(db);
const input=await request.json();
try {
if(input.kind==="measure"){
 let reads=0,writes=0,queries=0;
 const measured=new OAuthStore({...db,first:async statement=>{const r=await db.all(statement);queries++;reads+=r.meta.rows_read;writes+=r.meta.rows_written;return r.results[0]??null},run:async statement=>{const r=await db.run(statement);queries++;reads+=r.meta.rows_read;writes+=r.meta.rows_written;return r}});
 const config=await db.all({sql:"SELECT value_json FROM configs WHERE config_key=? LIMIT 1",bindings:["instance"]});
 if(JSON.parse(config.results[0].value_json).publicOrigin+"/mcp"!==input.resource)throw Error("origin");
 const user=await measured.authenticate(input.token,input.resource);
 return Response.json({queries,reads,writes,configReads:config.meta.rows_read,configWrites:config.meta.rows_written,valid:!!user,count:user?.siteIds.length??0,bytes:new TextEncoder().encode(JSON.stringify(user?.siteIds??[])).length});
}
return Response.json(input.kind==="access"?await store.authenticate(input.token,input.resource):await exchange(store,input));
}catch{return new Response(null,{status:500})}
}}`,
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "neutral",
  external: ["node:*"],
});
const mf = new Miniflare(
  convertV4MiniflareOptions({
    modules: true,
    script: bundle.outputFiles[0].text,
    compatibilityDate: "2026-03-01",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "test" },
  }),
);
try {
  const db = await mf.getD1Database("DB");
  const run = (sql, ...args) =>
    db
      .prepare(sql)
      .bind(...args)
      .run();
  const digest = (value) =>
    createHash("sha256").update(value).digest("base64url");
  const random = () => randomBytes(32).toString("base64url");
  const resource = "https://example.org/mcp";
  const call = (input) =>
    mf.dispatchFetch("https://example.org/", {
      method: "POST",
      body: JSON.stringify(input),
    });
  const invoke = async (input) => {
    const r = await call(input);
    assert.equal(r.status, 200);
    return r.json();
  };
  const sql = `CREATE TABLE configs(config_key TEXT PRIMARY KEY,value_json TEXT NOT NULL);
INSERT INTO configs VALUES('instance','{"publicOrigin":"https://example.org","epoch":"smoke"}');
CREATE TABLE users(id TEXT PRIMARY KEY,system_role TEXT);
CREATE TABLE sites(id TEXT PRIMARY KEY,team_id TEXT);
CREATE INDEX idx_sites_team ON sites(team_id);
CREATE TABLE team_members(team_id TEXT,user_id TEXT,site_ids_json TEXT,role TEXT,PRIMARY KEY(team_id,user_id));
INSERT INTO users VALUES('u','user');
INSERT INTO sites VALUES('s','t');
INSERT INTO team_members VALUES('t','u','[]','member');
${readFileSync("migrations/0053_oauth.sql", "utf8")}
${readFileSync("migrations/0055_oauth_team_scope.sql", "utf8")}
${readFileSync("migrations/0056_oauth_client_bindings.sql", "utf8")}
INSERT INTO oauth_clients(id,name,redirects,registration,expires_at) VALUES('c','Client','[]','manual',unixepoch()+10000);`;
  await db.batch(
    sql
      .split(";")
      .filter((s) => s.trim())
      .map((s) => db.prepare(s)),
  );
  async function issue() {
    const id = random(),
      token = random(),
      verifier = random();
    await run(
      "INSERT INTO oauth_grants(id,client_id,user_id,team_id,scope,resource,redirect_uri,expires_at) VALUES(?,'c','u','t','analytics:read',?,'https://client.org/',unixepoch()+7200)",
      id,
      resource,
    );
    await run("INSERT INTO oauth_grant_sites VALUES(?,'s')", id);
    await run(
      "INSERT INTO oauth_credentials(hash,grant_id,version,kind,challenge,expires_at,purge_at) VALUES(?,?,1,'code',?,unixepoch()+300,unixepoch()+300)",
      digest(token),
      id,
      digest(verifier),
    );
    return {
      kind: "code",
      clientId: "c",
      token,
      verifier,
      redirect: "https://client.org/",
    };
  }
  const access = (pair) => ({
    kind: "access",
    token: pair.access_token,
    resource,
  });
  const refresh = (pair) => ({
    kind: "refresh",
    clientId: "c",
    token: pair.refresh_token,
  });
  for (const n of [32, 16]) {
    const code = await issue();
    const input = n === 32 ? code : refresh(await invoke(code));
    const wins = (
      await Promise.all(Array.from({ length: n }, () => invoke(input)))
    ).filter(Boolean);
    assert.equal(wins.length, 1);
    assert.equal(await invoke(access(wins[0])), null);
    console.log(n, input.kind, "1 success, replay revoked grant");
  }
  const code = await issue();
  for (const bad of [
    { clientId: "b" },
    { resource: resource + "x" },
    { scope: "site:write" },
    { verifier: random() },
    { redirect: "https://other.org/" },
  ])
    assert.equal(await invoke({ ...code, ...bad }), null);
  let input = code;
  for (const kind of ["code", "refresh"]) {
    await run(
      "CREATE TRIGGER fail_refresh BEFORE INSERT ON oauth_credentials WHEN NEW.kind='refresh' BEGIN SELECT RAISE(ABORT,'test'); END",
    );
    const count = () =>
      db.prepare("SELECT COUNT(*) AS n FROM oauth_credentials").first("n");
    const previous = await count();
    assert.equal((await call(input)).status, 500);
    assert.equal(await count(), previous);
    await run("DROP TRIGGER fail_refresh");
    const pair = await invoke(input);
    assert.deepEqual((await invoke(access(pair))).siteIds, ["s"]);
    assert.equal(
      await invoke({ ...access(pair), resource: "https://example.org/api/v1" }),
      null,
    );
    input = refresh(pair);
    console.log(kind, "rollback and retry passed");
  }
  await run("UPDATE team_members SET site_ids_json='[\"other\"]'");
  assert.equal(await invoke(input), null);
  await run("UPDATE team_members SET site_ids_json='[]'");
  const bad = await issue();
  for (let n = 0; n < 5; n++)
    assert.equal(await invoke({ ...bad, verifier: random() }), null);
  assert.equal(await invoke(bad), null);
  const pair = await invoke(await issue());
  assert.ok(pair.expires_in > 0 && pair.expires_in <= 3600);
  const measure = { ...access(pair), kind: "measure" };
  const cold = await invoke(measure);
  const samples = [];
  for (let n = 0; n < 40; n++) {
    const start = performance.now();
    const sample = await invoke(measure);
    samples.push(performance.now() - start);
    assert.ok(sample.valid);
    assert.equal(sample.writes, 0);
    assert.equal(sample.queries, 1);
    assert.equal(sample.configWrites, 0);
    assert.ok(sample.configReads > 0);
  }
  samples.sort((a, b) => a - b);
  console.log(
    "local auth first use",
    cold,
    "steady",
    await invoke(measure),
    "wall ms n=40 p50",
    samples[19].toFixed(2),
    "p95",
    samples[37].toFixed(2),
  );
  // Keep synthetic IDs realistic in width and use the same team index as D1.
  const grant = (await invoke(access(pair))).grantId;
  for (const count of [1, 10, 100, 1000]) {
    await run("DELETE FROM sites WHERE id<>'s'");
    if (count > 1)
      await run(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO sites SELECT printf('00000000-0000-0000-0000-%012d',i),'t' FROM n",
        count - 1,
      );
    for (const mode of ["static", "dynamic", "restricted"]) {
      const restricted = mode === "restricted";
      await run(
        "UPDATE oauth_grants SET dynamic_team=? WHERE id=?",
        Number(mode !== "static"),
        grant,
      );
      await run(
        "UPDATE team_members SET site_ids_json=?",
        restricted ? '["s"]' : "[]",
      );
      const expected = mode === "dynamic" ? count : 1;
      const durations = [];
      let row;
      for (let i = 0; i < 20; i++) {
        const start = performance.now();
        row = await invoke(measure);
        durations.push(performance.now() - start);
        assert.equal(row.count, expected);
        assert.equal(row.writes, 0);
        assert.equal(row.queries, 1);
        assert.ok(
          row.reads <= 40 + 4 * expected,
          "site lookup must scale with visible IDs for these fixtures",
        );
      }
      durations.sort((a, b) => a - b);
      console.log(
        "scope",
        count,
        mode,
        "ids",
        row.count,
        "jsonBytes",
        row.bytes,
        "reads",
        row.reads,
        "p50",
        durations[9].toFixed(2),
        "p95",
        durations[18].toFixed(2),
      );
    }
    await run("UPDATE team_members SET site_ids_json='[\"absent\"]'");
    assert.equal((await invoke(measure)).valid, false);
    await run("UPDATE team_members SET site_ids_json='[]'");
  }
  await run("UPDATE oauth_grants SET dynamic_team=0 WHERE id=?", grant);
  await run("DELETE FROM sites WHERE id<>'s'");
  const rotate = refresh(pair);
  for (const change of [
    { resource: resource + "/other" },
    { scope: "analysis:write" },
    { clientId: "other" },
  ]) {
    assert.equal(await invoke({ ...rotate, ...change }), null);
  }
  const [rotated] = await Promise.all([
    invoke(rotate),
    run("UPDATE oauth_grants SET revoked_at=unixepoch()"),
  ]);
  if (rotated) assert.equal(await invoke(access(rotated)), null);
  assert.equal(await invoke(access(pair)), null);
  const versioned = await invoke(await issue());
  const [raced] = await Promise.all([
    invoke(refresh(versioned)),
    run("UPDATE oauth_grants SET version=version+1 WHERE revoked_at IS NULL"),
  ]);
  if (raced) assert.equal(await invoke(access(raced)), null);
  assert.equal(await invoke(access(versioned)), null);
  console.log(
    "verifier limit, refresh binding, concurrent revocation and version change passed",
  );
  await run("UPDATE oauth_grants SET revoked_at=unixepoch()");
  assert.equal(await invoke(input), null);
  console.log("membership and revocation passed");
  const livePair = await invoke(await issue());
  for (const [change, restore] of [
    [
      "UPDATE oauth_clients SET disabled=1",
      "UPDATE oauth_clients SET disabled=0",
    ],
    ["UPDATE sites SET team_id='other'", "UPDATE sites SET team_id='t'"],
    [
      "UPDATE oauth_clients SET expires_at=unixepoch()-1",
      "UPDATE oauth_clients SET expires_at=unixepoch()+10000",
    ],
    [
      "UPDATE team_members SET site_ids_json='[\"other\"]'",
      "UPDATE team_members SET site_ids_json='[]'",
    ],
  ]) {
    await run(change);
    assert.equal(await invoke(access(livePair)), null);
    assert.equal(await invoke(refresh(livePair)), null);
    await run(restore);
    assert.deepEqual((await invoke(access(livePair))).siteIds, ["s"]);
  }
  const expired = await issue();
  await run(
    "UPDATE oauth_credentials SET expires_at=unixepoch()-1 WHERE hash=?",
    digest(expired.token),
  );
  assert.equal(await invoke(expired), null);
  const racedCode = await issue();
  const attempts = await Promise.all(
    Array.from({ length: 12 }, () =>
      invoke({ ...racedCode, verifier: random() }),
    ),
  );
  assert.ok(attempts.every((v) => v === null));
  assert.equal(await invoke(racedCode), null);
  assert.equal(
    await db
      .prepare("SELECT attempts FROM oauth_credentials WHERE hash=?")
      .bind(digest(racedCode.token))
      .first("attempts"),
    5,
  );
  await run("DELETE FROM users WHERE id='u'");
  assert.equal(await invoke(access(livePair)), null);
  assert.equal(await invoke(refresh(livePair)), null);
  console.log(
    "disabled/expired client, site reassignment, membership, expired code, concurrent verifier limit and deleted user passed",
  );
} finally {
  await mf.dispose();
}
