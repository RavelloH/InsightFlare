import type { DatabaseStatement } from "@/lib/db";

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
 * Only for one atomic legacy event batch. The first insertion establishes
 * the dictionary ID and created_at; later upserts only change last_seen_at.
 * Event/node/value statements look up the ID, not its timestamps. Preserve
 * first insertion order and the final (not maximum) seen_at value.
 * Never carry this state across a receipt, a D1 await or a failed batch.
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
