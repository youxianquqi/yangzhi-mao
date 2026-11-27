import type { DatabaseSync } from 'node:sqlite';
import { escapeFtsPhrase } from './search-tokens.ts';

const VERSION = `1:${process.versions.unicode}:${process.versions.icu}`;
const MARKER = 'recall_substring_schema';

export const RECALL_SUBSTRING_SCHEMA = `
  CREATE VIRTUAL TABLE IF NOT EXISTS recall_substring_fts USING fts5(
    exp_id UNINDEXED, branch_id UNINDEXED, quote, topic,
    tokenize = 'trigram case_sensitive 1'
  );
  CREATE TABLE IF NOT EXISTS recall_substring_dirty (exp_id TEXT PRIMARY KEY
    REFERENCES experiences(id) ON DELETE CASCADE ON UPDATE CASCADE) STRICT;
  CREATE TRIGGER IF NOT EXISTS recall_substring_insert AFTER INSERT ON experiences BEGIN
    INSERT OR IGNORE INTO recall_substring_dirty VALUES (new.id);
  END;
  CREATE TRIGGER IF NOT EXISTS recall_substring_update AFTER UPDATE OF quote, topic, id, branch_id, invalidated ON experiences
  WHEN new.invalidated = 0 BEGIN
    INSERT OR IGNORE INTO recall_substring_dirty VALUES (new.id);
  END;
  CREATE TRIGGER IF NOT EXISTS recall_substring_delete AFTER DELETE ON experiences BEGIN
    DELETE FROM recall_substring_dirty WHERE exp_id = old.id;
  END;
`;

export function recallSubstringIndexReady(db: DatabaseSync): boolean {
  return db.prepare('SELECT value FROM store_meta WHERE key = ?').get(MARKER)?.value === VERSION;
}

function isIndexable(value: string): boolean {
  // In Unicode mode a paired surrogate is a single astral code point, not a match.
  return !value.includes('\0') && !/[\uD800-\uDFFF]/u.test(value);
}

// Interleave boundaries so a single Han character still has a trigram. This is
// candidate selection only: exact checks on the authoritative quote/topic still decide hits.
function trigramText(value: string): string {
  return '\x1f' + [...value].join('\x1f') + '\x1f';
}

function substringWriter(db: DatabaseSync) {
  const insert = db.prepare('INSERT INTO recall_substring_fts (exp_id, branch_id, quote, topic) VALUES (?, ?, ?, ?)');
  const clearDirty = db.prepare('DELETE FROM recall_substring_dirty WHERE exp_id = ?');
  return (id: string, branchId: string, quote: string, topic: string | null) => {
    const q = quote.normalize('NFKC').toLowerCase();
    const t = (topic ?? '').normalize('NFKC').toLowerCase();
    if (!isIndexable(q) || !isIndexable(t)) return;
    insert.run(id, branchId, trigramText(q), trigramText(t));
    clearDirty.run(id);
  };
}

export function indexRecallSubstring(db: DatabaseSync, id: string, branchId: string, quote: string, topic: string | null): void {
  if (recallSubstringIndexReady(db)) substringWriter(db)(id, branchId, quote, topic);
}

/** Called only in an explicit write transaction (migration or index rebuild). */
export function rebuildRecallSubstringIndex(db: DatabaseSync, branchId?: string): void {
  if (branchId === undefined) {
    db.exec(RECALL_SUBSTRING_SCHEMA);
    db.exec('DELETE FROM recall_substring_fts');
  } else {
    if (!recallSubstringIndexReady(db)) return;
    db.prepare('DELETE FROM recall_substring_fts WHERE branch_id = ?').run(branchId);
  }
  const condition = branchId === undefined ? '' : ' AND branch_id = ?';
  const params = branchId === undefined ? [] : [branchId];
  db.prepare(`INSERT OR IGNORE INTO recall_substring_dirty SELECT id FROM experiences WHERE invalidated = 0${condition}`)
    .run(...params);
  const write = substringWriter(db);
  for (const row of db.prepare(`SELECT id, branch_id, quote, topic FROM experiences WHERE invalidated = 0${condition}`)
    .iterate(...params)) {
    write(String(row.id), String(row.branch_id), String(row.quote), row.topic === null ? null : String(row.topic));
  }
  if (branchId === undefined) {
    db.prepare('INSERT OR REPLACE INTO store_meta VALUES (?, ?)').run(MARKER, VERSION);
  }
}

export function findRecallSubstringCandidates(
  db: DatabaseSync,
  branchIds: readonly string[],
  terms: readonly string[],
): Set<string> | undefined {
  if (!terms.length || terms.some((term) => !isIndexable(term) ||
    ([...term].length < 3 && !/^[\u3400-\u4dbf\u4e00-\u9fff]{1,2}$/u.test(term)))) return undefined;
  if (!recallSubstringIndexReady(db)) return undefined;
  const search = db.prepare(`
    SELECT exp_id FROM recall_substring_fts WHERE recall_substring_fts MATCH ?
      AND branch_id IN (${branchIds.map(() => '?').join(', ')})
  `);
  const ids = new Set<string>();
  // Keep the MATCH expression below FTS5's parser depth limit on mixed text.
  for (let i = 0; i < terms.length; i += 16) {
    const phrase = terms.slice(i, i + 16).map((term) => escapeFtsPhrase(trigramText(term))).join(' OR ');
    for (const row of search.all(phrase, ...branchIds)) ids.add(String(row.exp_id));
  }
  for (const row of db.prepare('SELECT exp_id FROM recall_substring_dirty').all()) ids.add(String(row.exp_id));
  return ids;
}
