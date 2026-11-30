import { describe, expect, it } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import { createSiteAnnotationsStore } from "@/lib/edge/sites/annotations-store";

describe("site annotations store", () => {
  it("provides scoped CRUD, ordered bounded pages and validated input", async () => {
    const db = createMigratedDatabase();
    try {
      db.exec(`
        INSERT INTO users (id, email) VALUES ('owner', 'owner@example.test');
        INSERT INTO teams (id, name, slug, owner_user_id)
          VALUES ('team', 'Team', 'team', 'owner');
        INSERT INTO sites (id, team_id, name, domain) VALUES
          ('site', 'team', 'Site', 'example.test'),
          ('other', 'team', 'Other', 'other.test');
      `);
      const store = createSiteAnnotationsStore(createSqliteD1Database(db));
      const a = await store.create(
        "site",
        { occurredAt: 1000, title: " A " },
        "owner",
      );
      const b = await store.create(
        "site",
        { occurredAt: 1000, title: "B" },
        null,
      );
      const c = await store.create(
        "site",
        { occurredAt: 2000, title: "C" },
        null,
      );
      await store.create("other", { occurredAt: 1000, title: "Other" }, null);
      expect(a.title).toBe("A");
      expect(await store.get("other", a.id)).toBeNull();
      expect(await store.patch("other", a.id, { title: "Wrong" })).toBeNull();
      expect(await store.remove("other", a.id)).toBe(false);
      expect(await store.get("site", a.id)).toEqual(a);

      const first = await store.list("site", {
        from: 1000,
        to: 2000,
        limit: 1,
      });
      expect(first.items).toHaveLength(1);
      expect(first.next).not.toBeNull();
      const second = await store.list("site", {
        from: 1000,
        to: 2000,
        limit: 1,
        cursor: first.next!,
      });
      expect(second.next).toBeNull();
      expect([first.items[0].id, second.items[0].id]).toEqual(
        [a.id, b.id].sort().reverse(),
      );
      expect((await store.list("site", { limit: 200 })).items[0].id).toBe(c.id);

      expect(
        await store.patch("site", a.id, {
          description: "release",
          occurredAt: 2500,
        }),
      ).toMatchObject({
        id: a.id,
        title: "A",
        description: "release",
        occurredAt: 2500,
      });
      expect(await store.remove("site", a.id)).toBe(true);
      expect(await store.remove("site", a.id)).toBe(false);
      expect(await store.get("site", a.id)).toBeNull();
      await expect(
        store.create("site", { occurredAt: -1, title: "invalid" }, null),
      ).rejects.toThrow(RangeError);
      await expect(store.list("site", { limit: 201 })).rejects.toThrow(
        RangeError,
      );
      await expect(store.patch("site", b.id, { title: " " })).rejects.toThrow(
        RangeError,
      );
    } finally {
      db.close();
    }
  });
});
