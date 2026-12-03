import type { DatabaseStatement } from "@/lib/db";
import { dictionarySql } from "@/lib/edge/ingest/legacy-event-statement-builder";
import type { DictionaryKind } from "@/lib/edge/ingest/types";

const dictionaryTags = new Set([
  "ingest.dictionary.name.upsert",
  "ingest.dictionary.key.upsert",
  "ingest.dictionary.path.upsert",
]);

function dictionaryKey(statement: DatabaseStatement): string | null {
  const b = statement.bindings;
  if (!dictionaryTags.has(statement.tag ?? "") || b?.length !== 5) return null;
  // These tags are emitted by prepareDictionaryUpsertStatement only.
  // Include the SQL and site identity as well as the unique dictionary value.
  return JSON.stringify([statement.tag, statement.sql, b[0], b[1], b[2]]);
}

/**
 * Per-owner, confirmed existence hints. V1 also skips last_seen_at updates
 * for cached dictionaries. Never cache numeric IDs or persist this cache.
 * An atomic existence guard prevents a stale hint from producing silent
 * INSERT OR IGNORE omissions (or NULL key IDs) after external deletion.
 */
export class ConfirmedDictionaryCache {
  private readonly keys = new Set<string>();
  private chars = 0;

  clear(): void {
    this.keys.clear();
    this.chars = 0;
  }

  confirm(statements: readonly DatabaseStatement[]): void {
    for (const statement of statements) {
      const key = dictionaryKey(statement);
      if (key === null || this.keys.has(key) || key.length > 512 * 1024)
        continue;
      while (this.keys.size >= 4096 || this.chars + key.length > 512 * 1024) {
        const oldest = this.keys.values().next().value;
        if (oldest === undefined) break;
        this.keys.delete(oldest);
        this.chars -= oldest.length;
      }
      this.keys.add(key);
      this.chars += key.length;
    }
  }

  prepare(
    sitePk: number,
    statements: readonly DatabaseStatement[],
  ): readonly DatabaseStatement[] {
    if (!this.keys.size) return statements;
    const retained: DatabaseStatement[] = [];
    const skipped = new Map<DictionaryKind, Set<string>>();
    for (const statement of statements) {
      const key = dictionaryKey(statement);
      const b = statement.bindings;
      if (
        key === null ||
        !this.keys.has(key) ||
        b?.[1] !== sitePk ||
        typeof b[2] !== "string"
      ) {
        retained.push(statement);
        continue;
      }
      const kind = statement.tag!.split(".")[2] as DictionaryKind;
      const values = skipped.get(kind) ?? new Set<string>();
      values.add(b[2]);
      skipped.set(kind, values);
    }
    if (!skipped.size) return statements;
    const guards: DatabaseStatement[] = [];
    let predicates: string[] = [];
    let bindings: (number | string)[] = [];
    const seal = () => {
      if (!predicates.length) return;
      guards.push({
        sql: `SELECT CASE WHEN ${predicates.join(" AND ")} THEN 1 ELSE json('dictionary_cache_miss') END`,
        bindings,
        tag: "ingest.v2.dictionary.guard",
      });
      predicates = [];
      bindings = [];
    };
    for (const [kind, values] of skipped) {
      const { table, column } = dictionarySql(kind);
      const list = [...values];
      for (let offset = 0; offset < list.length;) {
        // Keep below D1's per-statement parameter limit. Bind the exact
        // strings used by the original upserts (including unusual keys).
        if (bindings.length >= 95) seal();
        const part = list.slice(offset, offset + 96 - bindings.length - 1);
        offset += part.length;
        predicates.push(
          `(SELECT COUNT(*) FROM ${table} WHERE site_pk = ? AND ${column} IN (${part.map(() => "?").join(",")})) = ${part.length}`,
        );
        bindings.push(sitePk, ...part);
      }
    }
    seal();
    return [...guards, ...retained];
  }
}

/**
 * Only for one atomic legacy event batch. The first insertion establishes
 * the dictionary ID and created_at; later upserts only change last_seen_at.
 * Event/node/value statements look up the ID, not its timestamps. Preserve
 * first insertion order and the final (not maximum) seen_at value.
 * Never carry this batch's positions across a receipt or D1 await.
 */
export class LegacyDictionaryBatch {
  readonly statements: DatabaseStatement[] = [];
  private readonly positions = new Map<string, number>();

  additionalCost(group: readonly DatabaseStatement[]): number {
    const added = new Set<string>();
    let cost = 0;
    for (const statement of group) {
      const key = dictionaryKey(statement);
      if (key === null) cost++;
      else if (!this.positions.has(key) && !added.has(key)) {
        added.add(key);
        cost++;
      }
    }
    return cost;
  }

  append(group: readonly DatabaseStatement[]): void {
    for (const statement of group) {
      const key = dictionaryKey(statement);
      const index = key === null ? undefined : this.positions.get(key);
      if (index === undefined) {
        if (key !== null) this.positions.set(key, this.statements.length);
        this.statements.push(statement);
      } else {
        const first = this.statements[index]!;
        this.statements[index] = {
          ...first,
          bindings: [...first.bindings!.slice(0, 4), statement.bindings![4]],
        };
      }
    }
  }
}
