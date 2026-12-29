// @vitest-environment node
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import { loadMigrations } from "@/../scripts/schema/database";
import {
  parseAccountPreferencesPatch,
  readAccountPreferences,
} from "@/lib/account-preferences";
import {
  compileD1Mutation,
  eq,
  jsonPatch,
  param,
  schema,
  update,
} from "@/lib/db";

describe("account preferences", () => {
  it("normalizes persisted values, legacy data, and automatic settings", () => {
    const legacy = { timeZone: "Asia/Tokyo", preferredLocale: "ja" };
    expect(readAccountPreferences(null, legacy)).toEqual(legacy);
    expect(readAccountPreferences("{broken", legacy)).toEqual(legacy);
    expect(readAccountPreferences([], legacy)).toEqual(legacy);
    expect(
      readAccountPreferences({ timeZone: 2, preferredLocale: false }, legacy),
    ).toEqual(legacy);
    expect(
      readAccountPreferences('{"timeZone":"","preferredLocale":""}', legacy),
    ).toEqual({
      timeZone: "",
      preferredLocale: "",
    });
    expect(
      readAccountPreferences({ timeZone: "Mars/Base", preferredLocale: "fr" }),
    ).toEqual({
      timeZone: "",
      preferredLocale: "",
    });
  });

  it("validates partial preference updates without filling unspecified keys", () => {
    expect(parseAccountPreferencesPatch({})).toEqual({ ok: true, patch: {} });
    expect(
      parseAccountPreferencesPatch({ timeZone: " Asia/Shanghai " }),
    ).toEqual({
      ok: true,
      patch: { timeZone: "Asia/Shanghai" },
    });
    expect(
      parseAccountPreferencesPatch({ timeZone: " ", preferredLocale: " zh " }),
    ).toEqual({
      ok: true,
      patch: { timeZone: "", preferredLocale: "zh" },
    });
    expect(parseAccountPreferencesPatch({ preferredLocale: "" })).toEqual({
      ok: true,
      patch: { preferredLocale: "" },
    });
    for (const value of [
      null,
      [],
      "bad",
      { timeZone: 1 },
      { timeZone: "Mars/Base" },
      { preferredLocale: 2 },
      { preferredLocale: "fr" },
      { unknown: true },
    ])
      expect(parseAccountPreferencesPatch(value)).toMatchObject({ ok: false });
  });

  it("reads and validates optional accessible display preferences", () => {
    expect(
      readAccountPreferences({
        timeZone: "Asia/Tokyo",
        contrastPreference: "high",
        colorVisionPreference: "accessible",
      }),
    ).toEqual({
      timeZone: "Asia/Tokyo",
      preferredLocale: "",
      contrastPreference: "high",
      colorVisionPreference: "accessible",
    });
    expect(
      readAccountPreferences({
        contrastPreference: "bad",
        colorVisionPreference: null,
      }),
    ).toEqual({ timeZone: "", preferredLocale: "" });
    expect(
      parseAccountPreferencesPatch({ contrastPreference: "system" }),
    ).toEqual({ ok: true, patch: { contrastPreference: "system" } });
    expect(
      parseAccountPreferencesPatch({ colorVisionPreference: "accessible" }),
    ).toEqual({ ok: true, patch: { colorVisionPreference: "accessible" } });
    expect(
      parseAccountPreferencesPatch({ contrastPreference: "dark" }),
    ).toMatchObject({ ok: false });
    expect(readAccountPreferences({ adaptiveIconInversion: false })).toEqual({
      timeZone: "",
      preferredLocale: "",
      adaptiveIconInversion: false,
    });
    expect(readAccountPreferences({ adaptiveIconInversion: "false" })).toEqual({
      timeZone: "",
      preferredLocale: "",
    });
    expect(
      parseAccountPreferencesPatch({ adaptiveIconInversion: false }),
    ).toEqual({ ok: true, patch: { adaptiveIconInversion: false } });
    expect(
      parseAccountPreferencesPatch({ adaptiveIconInversion: true }),
    ).toEqual({ ok: true, patch: { adaptiveIconInversion: true } });
    expect(
      parseAccountPreferencesPatch({ adaptiveIconInversion: null }),
    ).toMatchObject({ ok: false });
    expect(
      parseAccountPreferencesPatch({ colorVisionPreference: true }),
    ).toMatchObject({ ok: false });
  });

  it("migrates existing accounts and removes obsolete columns in the same migration", () => {
    const db = new DatabaseSync(":memory:");
    try {
      const migrations = loadMigrations();
      const migration = migrations.find(
        ({ file }) => file === "0047_user_account_preferences.sql",
      );
      expect(migration).toBeDefined();
      for (const item of migrations) {
        if (item === migration) break;
        db.exec(item.sql);
      }
      db.exec(
        "INSERT INTO users (id,username,email,timezone,preferred_locale) VALUES ('a','aaa','a@example.test','Asia/Tokyo','ja'),('b','bbb','b@example.test','','')",
      );
      db.exec(migration!.sql);
      const prefs = (id: string) =>
        JSON.parse(
          String(
            db.prepare("SELECT preferences_json FROM users WHERE id=?").get(id)
              ?.preferences_json,
          ),
        );
      expect(prefs("a")).toEqual({
        timeZone: "Asia/Tokyo",
        preferredLocale: "ja",
      });
      expect(prefs("b")).toEqual({ timeZone: "", preferredLocale: "" });
      const set = compileD1Mutation(
        update(schema.users, (columns) => ({
          set: {
            preferences_json: jsonPatch(
              columns.preferences_json,
              param(
                JSON.stringify({
                  future: { mode: "high" },
                  contrastPreference: "high",
                  colorVisionPreference: "accessible",
                }),
              ),
            ),
          },
          where: eq(columns.id, param("a")),
        })),
      );
      db.prepare(set.sql).run(...((set.bindings ?? []) as string[]));
      const zone = compileD1Mutation(
        update(schema.users, (columns) => ({
          set: {
            preferences_json: jsonPatch(
              columns.preferences_json,
              param('{"timeZone":"Europe/London"}'),
            ),
          },
          where: eq(columns.id, param("a")),
        })),
      );
      db.prepare(zone.sql).run(...((zone.bindings ?? []) as string[]));
      const columns = db
        .prepare("PRAGMA table_info(users)")
        .all()
        .map((row) => row.name);
      expect(columns).not.toContain("timezone");
      expect(columns).not.toContain("preferred_locale");
      expect(columns).toContain("preferences_json");
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='users'",
          )
          .all(),
      ).toEqual([]);
      expect(prefs("a")).toEqual({
        timeZone: "Europe/London",
        preferredLocale: "ja",
        future: { mode: "high" },
        contrastPreference: "high",
        colorVisionPreference: "accessible",
      });
      const change = compileD1Mutation(
        update(schema.users, (columns) => ({
          set: {
            preferences_json: jsonPatch(
              columns.preferences_json,
              param('{"preferredLocale":"en"}'),
            ),
          },
          where: eq(columns.id, param("a")),
        })),
      );
      db.prepare(change.sql).run(...((change.bindings ?? []) as string[]));
      expect(prefs("a")).toEqual({
        timeZone: "Europe/London",
        preferredLocale: "en",
        future: { mode: "high" },
        contrastPreference: "high",
        colorVisionPreference: "accessible",
      });
      db.exec(
        "INSERT INTO users (id,username,email) VALUES ('c','ccc','c@example.test')",
      );
      expect(prefs("c")).toEqual({});
    } finally {
      db.close();
    }
  });
});
