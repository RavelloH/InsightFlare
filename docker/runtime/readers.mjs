// Which reads are short, and how many processors there are for the reports.
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Tables of accounts, settings and states: a statement that reads only these is
 * short. A table that is in neither list counts as a large one, which costs
 * waiting and never a wrong result.
 */
export const SHORT_TABLES = new Set([
  "account_action_tokens",
  "ai_cf_connections",
  "ai_cf_hosts",
  "ai_cf_sites",
  "ai_request_buffer_cleanup",
  "ai_request_hostnames",
  "ai_request_server_hour_issues",
  "ai_request_server_sites",
  "analysis_definitions",
  "annotations",
  "api_keys",
  "configs",
  "d1_migrations",
  "dashboards",
  "event_hourly_aggregation_state",
  "event_m3_upgrade_guard",
  "event_m3_upgrade_state",
  "event_names",
  "event_payload_indexes",
  "ingest_streams",
  "mcp_resource_create_receipts",
  "notification_channels",
  // These two grow, but are only read by person or team, through an index.
  "notification_deliveries",
  "notification_messages",
  "notification_rule_channel_refs",
  "notification_rules",
  "oauth_clients",
  "oauth_consents",
  "oauth_credentials",
  "oauth_grant_sites",
  "oauth_grant_teams",
  "oauth_grants",
  "oauth_limits",
  "saved_filters",
  "scheduled_task_schedule_state",
  "site_identities",
  "site_insight_changes",
  "site_insight_settings",
  "site_insights",
  "sites",
  "team_members",
  "teams",
  "users",
  "visit_hourly_aggregation_state",
  "widgets",
  "sqlite_sequence",
  "sqlite_stat1",
]);

/** Tables that grow with visits, events or time and are read in bulk. */
export const LARGE_TABLES = new Set([
  "ai_cf_hour_blocks",
  "ai_cf_hour_state",
  "ai_cf_source_changes",
  "ai_request_server_batches",
  "ai_requests_hourly",
  "archive_objects",
  "custom_event_json_keys",
  "custom_event_json_nodes",
  "custom_event_json_paths",
  "custom_event_json_values",
  "custom_event_names",
  "custom_events",
  "event_dirty_hours",
  "event_hourly_rollups",
  "event_property_definitions",
  "event_property_paths",
  "event_property_value_catalog",
  "events",
  "revenue_conflicts",
  "scheduled_task_run_logs",
  "scheduled_task_runs",
  "site_insight_days",
  "visit_hourly_rollups",
  "visits",
]);

/**
 * Whether SQLite reaches every row through its whole unique key. Such a
 * statement is short however large the table is. Collection looks up in this way
 * which events are stored already, and must not wait for reports.
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {unknown[]} values of the parameters: some indexes depend on them
 */
export function findsRowsByKey(db, sql, values) {
  const steps = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values);
  return steps.every(({ detail }) => {
    if (/^SCAN /.test(detail)) return / VIRTUAL TABLE /.test(detail);
    if (!/^SEARCH /.test(detail)) return true;
    if (/ USING INTEGER PRIMARY KEY \(rowid=\?\)/.test(detail)) return true;
    const [, index, terms] =
      / USING (?:COVERING )?INDEX (\S+) \((.*)\)/.exec(detail) ?? [];
    if (!index) return false;
    const { unique, columns } = db
      .prepare(
        `SELECT list."unique", count(*) AS columns
         FROM sqlite_schema AS entry, pragma_index_list(entry.tbl_name) AS list,
           pragma_index_info(list.name)
         WHERE entry.name = ?1 AND list.name = ?1`,
      )
      .get(index);
    return unique === 1 && terms.split("=?").length - 1 === columns;
  });
}

/**
 * How many processors the container may use. Node sees `--cpuset-cpus`, but not
 * always `--cpus`, which is a share of the time of all of them.
 */
export function processors(cgroup = "/sys/fs/cgroup") {
  const numbers = (name) => {
    try {
      const text = readFileSync(path.join(cgroup, name), "utf8");
      return text.trim().split(/\s+/).map(Number);
    } catch {
      return [];
    }
  };
  // Version 2 of cgroups says "max" without a limit, version 1 says -1.
  let [quota, period] = numbers("cpu.max");
  if (!period) {
    [quota] = numbers("cpu/cpu.cfs_quota_us");
    [period] = numbers("cpu/cpu.cfs_period_us");
  }
  const limit = quota > 0 ? quota / period : Infinity;
  return Math.min(os.availableParallelism(), limit);
}
