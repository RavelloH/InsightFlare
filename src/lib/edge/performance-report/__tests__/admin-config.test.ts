import { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { handlePerformanceReportingConfigAdmin } from "@/lib/edge/admin/system/performance-reporting-config";
import type { Env } from "@/lib/edge/types";

const requireActor = vi.hoisted(() => vi.fn());
vi.mock("@/lib/edge/admin/auth", () => ({ requireActor }));
const url = "https://app.test/api/private/admin/performance-reporting-config";
function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE configs(config_key TEXT PRIMARY KEY,value_json TEXT NOT NULL,created_at INTEGER,updated_at INTEGER)",
  );
  const env = {
    DB: createSqliteD1Database(db),
    INSIGHTFLARE_PERFORMANCE_REPORTING_RECEIVER_READY: "1",
  } as unknown as Env;
  return { db, env };
}
describe("performance reporting administrator API", () => {
  beforeEach(() => {
    requireActor.mockReset();
    requireActor.mockResolvedValue({ isAdmin: true });
  });
  it("denies unauthenticated and non-system-admin requests without reading or writing configuration", async () => {
    const { db, env } = fixture();
    try {
      const denied = new Response("unauthorized", { status: 401 });
      requireActor.mockResolvedValueOnce(denied);
      expect(
        await handlePerformanceReportingConfigAdmin(new Request(url), env),
      ).toBe(denied);
      requireActor.mockResolvedValueOnce({ isAdmin: false });
      expect(
        (
          await handlePerformanceReportingConfigAdmin(
            new Request(url, { method: "PATCH", body: '{"enabled":false}' }),
            env,
          )
        ).status,
      ).toBe(403);
      expect(db.prepare("SELECT COUNT(*) AS n FROM configs").get()?.n).toBe(0);
    } finally {
      db.close();
    }
  });
  it("reads the default, rejects unsupported methods and malformed config, persists only a boolean setting", async () => {
    const { db, env } = fixture();
    try {
      const get = async () =>
        handlePerformanceReportingConfigAdmin(new Request(url), env);
      const patch = async (body: string) =>
        handlePerformanceReportingConfigAdmin(
          new Request(url, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body,
          }),
          env,
        );
      expect(await (await get()).json()).toMatchObject({
        ok: true,
        data: { enabled: true, effective: true },
      });
      expect(
        (
          await handlePerformanceReportingConfigAdmin(
            new Request(url, { method: "POST" }),
            env,
          )
        ).status,
      ).toBe(405);
      for (const body of ["{}", '{"enabled":0}', '{"enabled":false,"extra":1}'])
        expect((await patch(body)).status).toBe(400);
      expect(db.prepare("SELECT COUNT(*) AS n FROM configs").get()?.n).toBe(0);
      expect(await (await patch('{"enabled":false}')).json()).toMatchObject({
        ok: true,
        data: { enabled: false, effective: false },
      });
      expect(await (await get()).json()).toMatchObject({
        data: { enabled: false },
      });
      expect(await (await patch('{"enabled":true}')).json()).toMatchObject({
        data: { enabled: true, effective: true },
      });
      expect(db.prepare("SELECT COUNT(*) AS n FROM configs").get()?.n).toBe(1);
    } finally {
      db.close();
    }
  });
});
