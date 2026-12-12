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
const store=new OAuthStore(createDatabaseRuntime(env.DB));
const input=await request.json();
try {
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
  const sql = `CREATE TABLE users(id TEXT PRIMARY KEY,system_role TEXT);
CREATE TABLE sites(id TEXT PRIMARY KEY,team_id TEXT);
CREATE TABLE team_members(team_id TEXT,user_id TEXT,site_ids_json TEXT,role TEXT,PRIMARY KEY(team_id,user_id));
INSERT INTO users VALUES('u','user');
INSERT INTO sites VALUES('s','t');
INSERT INTO team_members VALUES('t','u','[]','member');
${readFileSync("migrations/0052_oauth.sql", "utf8")}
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
  await run("UPDATE oauth_grants SET revoked_at=unixepoch()");
  assert.equal(await invoke(input), null);
  console.log("membership and revocation passed");
} finally {
  await mf.dispose();
}
