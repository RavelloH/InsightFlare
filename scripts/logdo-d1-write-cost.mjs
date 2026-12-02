// Bounded D1-only cost experiment using the actual shared Visit SQL builders.
// Explicit opt-in, isolated temporary database, never a production binding.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "esbuild";

if (
  !process.argv.includes("--remote") &&
  !process.argv.includes("--build-only")
)
  throw new Error("Use --build-only or explicitly opt in with --remote");
const root = process.cwd();
const name = "if-logdo-d1-cost-" + randomBytes(6).toString("hex");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), name + "-"));
const config = path.join(dir, "wrangler.json");
const entry = path.join(dir, "sql.mjs");
const wrangler = path.join(root, "node_modules/wrangler/bin/wrangler.js");
let created = false;
function cli(args) {
  const result = spawnSync(
    process.execPath,
    [wrangler, ...args, "--config", config],
    {
      cwd: root,
      encoding: "utf8",
      timeout: 90_000,
      windowsHide: true,
      env: { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" },
    },
  );
  if (result.status !== 0)
    throw new Error(
      "Wrangler " +
        args.slice(0, 2).join(" ") +
        " failed: " +
        (result.stderr ?? "").slice(-2000),
    );
  return result.stdout ?? "";
}
const literal = (value) => {
  if (value === null) return "NULL";
  if (typeof value === "number") {
    assert.ok(Number.isFinite(value));
    return String(value);
  }
  assert.equal(typeof value, "string");
  return "'" + value.replaceAll("'", "''") + "'";
};
function render(statement) {
  let i = 0;
  const sql = statement.sql.replaceAll("?", () =>
    literal(statement.bindings[i++]),
  );
  assert.equal(i, statement.bindings.length);
  return sql.trim();
}
function query(sql) {
  return JSON.parse(
    cli(["d1", "execute", name, "--remote", "--command", sql, "--json"]),
  );
}
const costs = (rows) =>
  rows.map((r) => {
    assert.equal(r.success, true);
    const { rows_read, rows_written, changes } = r.meta;
    assert.ok(
      Number.isSafeInteger(rows_read) && Number.isSafeInteger(rows_written),
    );
    return { read: rows_read, write: rows_written, changes };
  });
const sum = (rows) =>
  rows.reduce(
    (a, b) => ({
      read: a.read + b.read,
      write: a.write + b.write,
      changes: a.changes + b.changes,
    }),
    { read: 0, write: 0, changes: 0 },
  );
try {
  fs.writeFileSync(
    config,
    JSON.stringify({ name, compatibility_date: "2026-03-01" }),
  );
  await build({
    stdin: {
      contents: `
      export {prepareVisitStatements} from "@/lib/edge/ingest/visit-statement-builder";
      export {visitUpsertSql,visitBindings} from "@/lib/edge/ingest/sql";
      export {planLogDoVisit} from "@/lib/edge/ingest/v2/writers/visit-writer";
    `,
      resolveDir: root,
      loader: "ts",
    },
    outfile: entry,
    bundle: true,
    format: "esm",
    platform: "node",
    tsconfig: path.join(root, "tsconfig.json"),
    logLevel: "warning",
  });
  const {
    prepareVisitStatements,
    visitUpsertSql,
    visitBindings,
    planLogDoVisit,
  } = await import(pathToFileURL(entry).href);
  const base = {
    visitId: "",
    siteId: "site",
    visitorId: "visitor",
    sessionId: "session",
    status: "open",
    startedAt: 1_800_000_000_000,
    lastActivityAt: 1_800_000_000_000,
    endedAt: null,
    finalizedAt: null,
    durationMs: null,
    durationSource: "",
    exitReason: "",
    pathname: "/page",
    queryString: "",
    hashFragment: "",
    hostname: "example.com",
    title: "Page",
    referrerUrl: "",
    referrerHost: "",
    utmSource: "",
    utmMedium: "",
    utmCampaign: "",
    utmTerm: "",
    utmContent: "",
    isEU: 0,
    country: "JP",
    region: "",
    regionCode: "",
    city: "",
    continent: "AS",
    latitude: null,
    longitude: null,
    postalCode: "",
    metroCode: "",
    timezone: "",
    asOrganization: "",
    uaRaw: "",
    browser: "",
    browserVersion: "",
    os: "",
    osVersion: "",
    deviceType: "desktop",
    screenWidth: null,
    screenHeight: null,
    language: "en",
    userId: "",
    userName: "",
    perfTtfbMs: null,
    perfFcpMs: null,
    perfLcpMs: null,
    perfCls: null,
    perfInpMs: null,
    createdAt: 1_800_000_000,
    updatedAt: 1_800_000_000,
  };
  const terminal = {
    ...base,
    status: "complete",
    lastActivityAt: base.startedAt + 1000,
    endedAt: base.startedAt + 1000,
    finalizedAt: base.startedAt + 1000,
    durationMs: 1000,
    durationSource: "leave",
    exitReason: "leave",
    updatedAt: base.updatedAt + 1,
  };
  const stages = [
    ["new-open", base],
    [
      "open-activity",
      {
        ...base,
        lastActivityAt: base.startedAt + 500,
        updatedAt: base.updatedAt + 1,
      },
    ],
    [
      "open-details",
      {
        ...base,
        lastActivityAt: base.startedAt + 500,
        perfLcpMs: 321,
        updatedAt: base.updatedAt + 2,
      },
    ],
    ["finalize", { ...terminal, perfLcpMs: 321 }],
    [
      "terminal-details",
      { ...terminal, perfLcpMs: 456, updatedAt: base.updatedAt + 3 },
    ],
    [
      "terminal-duration",
      {
        ...terminal,
        perfLcpMs: 456,
        durationMs: 2000,
        updatedAt: base.updatedAt + 4,
      },
    ],
    [
      "terminal-noop",
      {
        ...terminal,
        perfLcpMs: 456,
        durationMs: 2000,
        updatedAt: base.updatedAt + 5,
      },
    ],
    [
      "terminal-duration-and-details",
      {
        ...terminal,
        durationMs: 3000,
        perfLcpMs: 789,
        updatedAt: base.updatedAt + 6,
      },
    ],
    [
      "terminal-null-fields",
      {
        ...terminal,
        endedAt: null,
        finalizedAt: null,
        durationMs: null,
        durationSource: "",
        exitReason: "",
        updatedAt: base.updatedAt + 7,
      },
    ],
    ["late-open", base],
    ["new-terminal", terminal],
  ];
  const groups = stages.map(([stage, row]) => {
    const rows = ["split", "combined", "logdo"].map((shape) => {
      const visitId =
        shape + (stage === "new-terminal" ? "-terminal" : "-chain");
      const r = { ...row, visitId };
      const statements =
        shape === "split"
          ? prepareVisitStatements(r, 1)
          : shape === "logdo"
            ? planLogDoVisit(r, 1)
            : [
                {
                  sql: visitUpsertSql(r.status),
                  bindings: visitBindings(r, 1),
                },
              ];
      return { shape, statements: statements.map(render) };
    });
    return { stage, rows };
  });
  if (process.argv.includes("--build-only")) {
    console.log("LOGDO_D1_WRITE_COST_BUILD_PASS", groups.length);
  } else {
    console.log("LOGDO_D1_WRITE_COST_STARTED", name);
    cli(["d1", "create", name, "--location", "apac", "--update-config=false"]);
    created = true;
    cli([
      "d1",
      "execute",
      name,
      "--remote",
      "--file",
      path.join(root, "docs/schema.sql"),
      "--yes",
    ]);
    query("INSERT INTO site_identities(site_pk,site_id) VALUES(1,'site')");
    for (const { stage, rows } of groups) {
      const ids = rows.map(
        (r) => r.shape + (stage === "new-terminal" ? "-terminal" : "-chain"),
      );
      const verify =
        "SELECT * FROM visits WHERE visit_id IN (" +
        ids.map(literal).join(",") +
        ") ORDER BY visit_id";
      // Obtain the data comparison in the same request. Never retry a
      // mutation if its response is uncertain.
      const results = query(
        [...rows.flatMap((r) => r.statements), verify].join(";\n"),
      );
      assert.equal(
        results.length,
        rows.reduce((n, r) => n + r.statements.length, 0) + 1,
      );
      let i = 0;
      const measured = rows.map((r) => {
        const perStatement = costs(results.slice(i, i + r.statements.length));
        i += r.statements.length;
        return { shape: r.shape, perStatement, total: sum(perStatement) };
      });
      const result = results.at(-1).results;
      assert.equal(result.length, rows.length);
      const normalized = result.map((r) =>
        Object.fromEntries(
          Object.entries(r).filter(([key]) => key !== "visit_id"),
        ),
      );
      for (const row of normalized.slice(1))
        assert.deepEqual(row, normalized[0], "business row mismatch " + stage);
      const baseline = measured.find((r) => r.shape === "split").total;
      const optimized = measured.find((r) => r.shape === "logdo").total;
      assert.ok(
        optimized.write <= baseline.write,
        "LogDO write regression " + stage,
      );
      if (
        stage === "terminal-duration" ||
        stage === "terminal-duration-and-details" ||
        stage === "terminal-null-fields"
      )
        assert.equal(
          optimized.write,
          1,
          "Non-indexed terminal update must only write the table row",
        );
      console.log("LOGDO_D1_WRITE_COST", JSON.stringify({ stage, measured }));
    }
  }
} finally {
  if (created) {
    cli(["d1", "delete", name, "--skip-confirmation"]);
    const list = JSON.parse(cli(["d1", "list", "--json"]));
    assert.ok(!list.some((d) => d.name === name), "Temporary D1 not removed");
    console.log("LOGDO_D1_WRITE_COST_CLEANUP", name, true);
  }
  fs.rmSync(dir, { recursive: true, force: true });
}
