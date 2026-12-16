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
import {UserOAuthStore} from "./src/lib/oauth/user-store";
import {UserGrantService} from "./src/lib/oauth/user-grants";
import {publicMetadataEnabled,verifiedClient} from "./src/lib/oauth/cimd";
import {createDatabaseRuntime} from "./src/lib/db/d1-runtime";
export default {async fetch(request,env){
const db=createDatabaseRuntime(env.DB);
const store=new UserOAuthStore(db,"smoke");
const input=await request.json();
try {
const service=new UserGrantService(db,"https://example.org","smoke");
if(input.kind==="runtimeFlags")return Response.json({publicMetadata:publicMetadataEnabled()});
if(input.kind==="cimdRedirectCompatibility"){
 const original=globalThis.fetch;
 const id="https://claude.ai/oauth/mcp-oauth-client-metadata";
 let mode=null;
 globalThis.fetch=async(url,init)=>{
  // Exercise the actual workerd Request constructor with production compatibility flags.
  const req=new Request(url,init);
  mode=req.redirect;
  if(input.redirect)return new Response(null,{status:302,headers:{Location:"https://example.org/"}});
  return Response.json({client_id:id,redirect_uris:["https://claude.ai/api/mcp/auth_callback"],token_endpoint_auth_method:"none",grant_types:["authorization_code","refresh_token"],response_types:["code"]},{headers:{"cache-control":"no-store"}});
 };
 try{const client=await verifiedClient(id);return Response.json({mode,accepted:!!client});}
 catch{return Response.json({mode,accepted:false});}
 finally{globalThis.fetch=original;}
}
if(input.kind==="consent")return Response.json(await service.consent(input.user,input.session,input.handle,input.selection));
if(input.kind==="edit")return Response.json(await service.edit(input.user,input.edit));
if(input.kind==="measure"){
 let reads=0,writes=0,queries=0;
 const measured=new UserOAuthStore({...db,first:async statement=>{const r=await db.all(statement);queries++;reads+=r.meta.rows_read;writes+=r.meta.rows_written;return r.results[0]??null},run:async statement=>{const r=await db.run(statement);queries++;reads+=r.meta.rows_read;writes+=r.meta.rows_written;return r},all:async statement=>{const r=await db.all(statement);queries++;reads+=r.meta.rows_read;writes+=r.meta.rows_written;return r}},"smoke");
 const config=await db.all({sql:"SELECT value_json FROM configs WHERE config_key=? LIMIT 1",bindings:["instance"]});
 if(JSON.parse(config.results[0].value_json).publicOrigin+"/mcp"!==input.resource)throw Error("origin");
 const user=await measured.authenticate(input.token,input.resource);
 const authQueries=queries,authReads=reads,authWrites=writes;
 const resolved=user?await measured.resolver(user).resolveTeam("t"):null;
 return Response.json({queries:authQueries,reads:authReads,writes:authWrites,resolveQueries:queries-authQueries,resolveReads:reads-authReads,resolveWrites:writes-authWrites,configReads:config.meta.rows_read,configWrites:config.meta.rows_written,valid:!!user,count:resolved?.siteIds.length??0,bytes:new TextEncoder().encode(JSON.stringify(resolved?.siteIds??[])).length});
}
if(input.kind==="access"){const identity=await store.authenticate(input.token,input.resource);const target=identity?await store.resolver(identity).resolveTeam("t"):null;return Response.json(identity?{...identity,siteIds:target?.siteIds??[]}:null)}
return Response.json(await exchange(store,input));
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
    compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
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
CREATE TABLE teams(id TEXT PRIMARY KEY);
INSERT INTO teams VALUES('t'),('other');
CREATE TABLE sites(id TEXT PRIMARY KEY,team_id TEXT);
CREATE INDEX idx_sites_team ON sites(team_id);
CREATE TABLE team_members(team_id TEXT,user_id TEXT,site_ids_json TEXT,role TEXT,PRIMARY KEY(team_id,user_id));
INSERT INTO users VALUES('u','user');
INSERT INTO sites VALUES('s','t');
INSERT INTO team_members VALUES('t','u','[]','member');
${readFileSync("migrations/0053_oauth.sql", "utf8")}
${readFileSync("migrations/0054_oauth_login_requests.sql", "utf8")}
${readFileSync("migrations/0055_oauth_team_scope.sql", "utf8")}
${readFileSync("migrations/0056_oauth_client_bindings.sql", "utf8")}
${readFileSync("migrations/0057_oauth_user_grants.sql", "utf8")}
${readFileSync("migrations/0061_oauth_edit_policy.sql", "utf8")}
INSERT INTO oauth_clients(id,name,redirects,registration,expires_at) VALUES('c','Client','[]','manual',unixepoch()+10000);`;
  await db.batch(
    sql
      .split(";")
      .filter((s) => s.trim())
      .map((s) => db.prepare(s)),
  );
  const access = (pair) => ({
    kind: "access",
    token: pair.access_token,
    resource,
  });
  assert.equal((await invoke({ kind: "runtimeFlags" })).publicMetadata, true);
  assert.deepEqual(await invoke({ kind: "cimdRedirectCompatibility" }), {
    mode: "manual",
    accepted: true,
  });
  assert.deepEqual(
    await invoke({ kind: "cimdRedirectCompatibility", redirect: true }),
    { mode: "manual", accepted: false },
  );
  await run(
    "UPDATE oauth_clients SET redirects=? WHERE id='c'",
    JSON.stringify(["https://client.org/"]),
  );
  await run("INSERT INTO sites VALUES('s2','t')");
  const pendingHandle = random(),
    pendingVerifier = random();
  await run(
    "INSERT INTO oauth_consents(hash,client_id,user_id,session_hash,request_json,expires_at) VALUES(?,'c','u','session',?,unixepoch()+600)",
    digest(pendingHandle),
    JSON.stringify({
      requested: "analytics:read",
      redirect: "https://client.org/",
      resource,
      challenge: digest(pendingVerifier),
      state: "state",
    }),
  );
  const approve = {
    kind: "consent",
    user: "u",
    session: "session",
    handle: pendingHandle,
    selection: { access: { mode: "all", ids: [] }, scope: "analytics:read" },
  };
  const grants = await Promise.all(
    Array.from({ length: 12 }, () => invoke(approve)),
  );
  const winners = grants.filter(Boolean);
  assert.equal(winners.length, 1);
  const winning = winners[0];
  const consentToken = await invoke({
    kind: "code",
    clientId: "c",
    resource,
    token: new URL(winning.redirect).searchParams.get("code"),
    verifier: pendingVerifier,
    redirect: "https://client.org/",
  });
  assert.ok(consentToken);
  const edit = (
    ids,
    revision = 1,
    confirmExpansion = false,
    mode = "sites",
  ) => ({
    kind: "edit",
    user: "u",
    edit: {
      id: winning.grantId,
      revision,
      scope: "analytics:read",
      access: { mode, ids },
      confirmExpansion,
    },
  });
  const edits = await Promise.all([invoke(edit(["s"])), invoke(edit(["s2"]))]);
  assert.equal(edits.filter((r) => r.status === "ok").length, 1);
  const chosen = edits[0].status === "ok" ? "s" : "s2";
  assert.deepEqual((await invoke(access(consentToken))).siteIds, [chosen]);
  assert.equal(
    (await invoke(edit([], 2, false, "all"))).status,
    "confirmation_required",
  );
  const restored = await invoke(edit([], 2, true, "all"));
  assert.equal(restored.reconnect, false);
  assert.deepEqual(restored.effective.access, { mode: "all", ids: [] });
  assert.deepEqual((await invoke(access(consentToken))).siteIds.sort(), [
    "s",
    "s2",
  ]);
  const pending = await invoke({
    ...edit([], 3, true, "all"),
    edit: {
      ...edit([], 3, true, "all").edit,
      scope: "analytics:read analysis:read",
    },
  });
  assert.equal(pending.status, "invalid");
  await run(
    "UPDATE oauth_clients SET allowed_scope='analytics:read analysis:read' WHERE id='c'",
  );
  const increased = edit([], 3, true, "all");
  increased.edit.scope = "analytics:read analysis:read";
  const saved = await invoke(increased);
  assert.equal(saved.reconnect, true);
  assert.deepEqual(saved.reauthorization, {
    scope: ["analysis:read"],
    access: false,
  });
  assert.deepEqual((await invoke(access(consentToken))).scopes, [
    "analytics:read",
  ]);
  assert.equal(
    (
      await invoke({
        kind: "refresh",
        clientId: "c",
        resource,
        token: consentToken.refresh_token,
      })
    ).scope,
    "analytics:read",
  );
  await run("DELETE FROM oauth_grants WHERE id=?", winning.grantId);
  await run("DELETE FROM sites WHERE id='s2'");
  console.log(
    "Workers public metadata flag, concurrent consent, concurrent edit, restoration inside consent and manual scope ceiling passed",
  );
  async function issue() {
    const id = random(),
      token = random(),
      verifier = random();
    await run(
      "INSERT INTO oauth_grants(id,client_id,user_id,access_mode,scope,resource,redirect_uri,expires_at) VALUES(?,'c','u','sites','analytics:read',?,'https://client.org/',unixepoch()+7200)",
      id,
      resource,
    );
    await run("INSERT INTO oauth_grant_sites VALUES(?,'s','t')", id);
    await run("INSERT INTO oauth_grant_teams VALUES(?,'t')", id);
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
  const hinted = await invoke({ ...(await issue()), scope: "site:write" });
  assert.equal(hinted.scope, "analytics:read");
  assert.equal(
    await invoke({ ...refresh(hinted), scope: "analytics:read analysis:read" }),
    null,
  );
  const code = await issue();
  for (const bad of [
    { clientId: "b" },
    { resource: resource + "x" },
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
        "UPDATE oauth_grants SET access_mode=? WHERE id=?",
        mode === "static" ? "sites" : "teams",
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
          row.resolveReads <= 40 + 4 * expected,
          "target resolution must scale with visible IDs for these fixtures",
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
        "resolveReads",
        row.resolveReads,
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
  await run("UPDATE oauth_grants SET access_mode='sites' WHERE id=?", grant);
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
