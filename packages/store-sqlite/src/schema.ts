import type { Database } from 'better-sqlite3';
import {
  checkOccurrences,
  checkPlace,
  entityKeys,
  hasSegmentedScript,
  lexicalIcuVersion,
  LEXICAL_VERSION,
  nodeKey,
  occurrencesOf,
  placeBox,
  tokenizerForVersion,
  type NodeRef,
} from '@oortmem/core';
import { BINARY_AUTO_THRESHOLD, binaryCode, bitWidth } from './binary.js';

const DAY_MS = 86_400_000;
import { startRabitqBuild, dropRabitqIndex, hasRabitqIndex } from './rabitq-store.js';

/**
 * 1: the Phase 1 store, one (org, customer, agent) scope per memory.
 * 2: levels (CON-61). Every memory has an address (`level` plus the fields
 *    that level has) and an author; Phase 1 memories become the owner's
 *    Planet, written by the agent that was their `agent_id`.
 * 3: judgment memory (CON-71). One nullable column, `judgment`, holds a `judgment` memory's
 *    decision as JSON; every other row has NULL. Additive: nothing else changes.
 * 4: tokeniser v2 (CON-110). The lexical index is `memories_fts2` (`FTS_TABLE`, renamed from
 *    `memories_fts`), declared with `FTS_TOKENIZE`, and holds core's
 *    version 2 tokens (CJK bigrams, Thai words, combining marks kept, Latin accents folded).
 *    `meta` records `lexical_version` and the ICU version the index was built with. The
 *    migration rebuilds the index from stored text; nothing else changes.
 * 5: spatial memory (CON-84). Two nullable columns, `place` (a memory's place as JSON) and
 *    `place_node` (its `nodeId`), and the R*Tree `memories_place` (`PLACE_TABLE`): one row per
 *    memory with coordinates, keyed by `rid`. Additive: no row, index or vector is rewritten.
 * 6: binary vector index (CON-17). Three triggers on `memories` call `oort_writer_v6()`
 *    (`WRITER_GUARD`), which only this version's connections define, so a writer that predates
 *    it fails loudly instead of leaving the index behind. The binary index itself,
 *    `memories_vec_bit` (`BIT_TABLE`), is built from the int8 vectors when the store asks for it
 *    (`vectorIndex`) and dropped again by `vectorIndex: 'int8'`. Additive: no row, vector or
 *    index of version 5 is rewritten.
 * 7: RaBitQ vector index (CON-25). The guard triggers call `oort_writer_v7()` instead, so a
 *    writer that predates it (which would not keep the index in step) fails loudly. The index
 *    itself, `memories_rq` and its three companion tables (`rabitq-store.ts`), is built from the
 *    int8 vectors when the store asks for it (`vectorIndex: 'rabitq'`) and dropped again by
 *    `int8` or `binary`. Additive: no row, vector or index of version 6 is rewritten.
 * 8: memory relationships (CON-148). `nodes` (a node key as a small integer), `memory_entities`
 *    (the entity index of current memories: one row per memory and normalised entity),
 *    `memory_links` (explicit, distilledFrom and recalledWith links, and blocks), and two columns
 *    on `memories`, `session_id` and `episode_seq` (a memory's place in its session). Every row
 *    of the new tables cascades with its memory. The guard triggers call `oort_writer_v8()`, so a
 *    writer that predates it (which would write a memory without its index rows) fails loudly.
 *    The migration fills them from the stored rows in one transaction; nothing is rewritten.
 * 9: a lexical index that deletes a row by its own terms (CON-159). `memories_fts2` is a plain
 *    contentless FTS5 table (no `contentless_delete`) with FTS5's `secure-delete` option on, and
 *    `memories_indexed` (`FTS_VALUES_TABLE`) keeps the exact strings each memory was indexed
 *    with. Every delete and rewrite hands those strings to FTS5's `'delete'` command, which
 *    removes the row's terms from the index at once, so `forget` no longer merges the index. The
 *    guard triggers call `oort_writer_v9()`. The migration rebuilds the index from the stored
 *    rows in one transaction; nothing else changes.
 * 10: event time. A nullable column, `occurred` (a memory's occurrences as JSON), and
 *    `memory_occurred` (`OCCURRED_TABLE`): one row per occurrence, its interval in epoch ms and
 *    whether the text stated it, indexed by start so a range read is one bounded index range.
 *    Rows cascade with their memory. The guard triggers call `oort_writer_v10()`, so a writer that
 *    predates it (which would leave the rows behind) fails loudly. The migration fills both from
 *    each stored memory's text, read against the time it was stored (`created_at`).
 */
export const SCHEMA_VERSION = 10;

/**
 * Judging predictions and what a person decided about them (`MemoryStore.predictions`): one row
 * per prediction, its record as JSON, with its address columns (as `memories` has them, so the
 * same grant predicate applies), its times and whether it is resolved. Like `meta` and `cursors`
 * it is created on every open when missing, so it needs no schema version: an Oort that
 * predates it never reads it, and a downgrade keeps it as it is. Backups copy it with the rest
 * of the file. A row is never a memory: no search or listing of memories reads this table.
 */
export const PREDICTION_TABLE = 'predictions';

/**
 * Recall feedback (`MemoryStore.feedback`): one row per feedback, its record as JSON, with its
 * address columns (so the same grant predicate applies, project included), the memory it is
 * about, its status, when it was given, and an applied `helped`'s key (unique: one per memory,
 * person and day). Created on every open when missing, like `predictions`, so it needs no schema
 * version. Indexed by memory and status (recall reads the open ones for the memories it returns,
 * and a forget removes every row about a memory, at every address), by node and time (listing),
 * by status, and pending rows alone by node and author (the pending caps count only those). A
 * row is never a memory: no search or listing of memories reads this table.
 */
export const FEEDBACK_TABLE = 'feedback';

/**
 * The binary index (schema version 6): one row per searchable (hot or warm) vector, with its
 * 1-bit code (`binaryCode`), its int8 vector for rescoring as an auxiliary column, and the int8
 * index's partition and filter columns. A dense query scans only the codes; it reads `rescore`
 * for its oversampled candidates alone, one row lookup each (design §3).
 */
export const BIT_TABLE = 'memories_vec_bit';

/**
 * The SQL function every write to `memories` calls through the guard triggers. A connection
 * defines it with `defineWriterGuard`; one that does not (an Oort that predates version 9) gets
 * `no such function: oort_writer_v9` and writes nothing.
 */
export const WRITER_GUARD = 'oort_writer_v10';

/** The version 9 guard's function, which a downgrade to version 9 puts back. */
const WRITER_GUARD_V9 = 'oort_writer_v9';

/** The version 8 guard's function, which a downgrade to version 8 puts back. */
const WRITER_GUARD_V8 = 'oort_writer_v8';

/** The version 7 guard's function, which a downgrade to version 7 puts back. */
const WRITER_GUARD_V7 = 'oort_writer_v7';
/** The version 6 guard's function, which a downgrade to version 6 puts back. */
const WRITER_GUARD_V6 = 'oort_writer_v6';

/** The event-time index of schema version 10. */
export const OCCURRED_TABLE = 'memory_occurred';

/** The link tables of schema version 8 (CON-148). */
export const NODE_TABLE = 'nodes';
export const ENTITY_TABLE = 'memory_entities';
export const LINK_TABLE = 'memory_links';

const GUARD_TRIGGERS = ['insert', 'update', 'delete'] as const;

/** Defines `WRITER_GUARD` on a connection, so its writes pass the guard triggers. */
export function defineWriterGuard(db: Database): void {
  db.function(WRITER_GUARD, { deterministic: true }, () => 1);
}

/** Creates the guard triggers on `memories` (idempotent), calling `fn`. */
function createWriterGuard(db: Database, fn = WRITER_GUARD): void {
  for (const op of GUARD_TRIGGERS) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS memories_writer_guard_${op}
      BEFORE ${op.toUpperCase()} ON memories BEGIN SELECT ${fn}(); END`);
  }
}

function dropWriterGuard(db: Database): void {
  for (const op of GUARD_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS memories_writer_guard_${op}`);
}

function bitTable(dimension: number): string {
  return `CREATE VIRTUAL TABLE ${BIT_TABLE} USING vec0(
        id TEXT PRIMARY KEY,
        embedding bit[${bitWidth(dimension)}],
        node_key TEXT PARTITION KEY,
        project_key TEXT,
        author_key TEXT,
        +rescore BLOB
      )`;
}

/** Whether the store has the binary index. */
export function hasBinaryIndex(db: Database): boolean {
  return exists(db, BIT_TABLE);
}

/** How many vectors a dense query searches: those of hot and warm memories. */
export function searchableVectors(db: Database): number {
  return (
    db
      .prepare<[], { n: number }>(
        `SELECT count(*) AS n FROM memories m
         WHERE m.tier != 'cold' AND EXISTS (SELECT 1 FROM memories_vec_rowids r WHERE r.id = m.id)`,
      )
      .get()?.n ?? 0
  );
}

/**
 * Creates the binary index and fills it from the int8 vectors of every hot and warm memory,
 * inside the caller's transaction. Paged by rid: better-sqlite3 cannot write while a statement
 * iterates. Says how many vectors it indexes first, as the lexical rebuild does.
 */
export function buildBinaryIndex(
  db: Database,
  dimension: number,
  log?: (message: string) => void,
): number {
  const n = searchableVectors(db);
  db.exec(bitTable(dimension));
  if (n > 0) log?.(`Building the binary vector index (${n} ${n === 1 ? 'vector' : 'vectors'})…`);
  const page = db.prepare<
    [number],
    {
      rid: number;
      id: string;
      embedding: Buffer;
      node_key: string;
      project_key: string;
      author_key: string;
    }
  >(
    `SELECT m.rid AS rid, v.id AS id, v.embedding AS embedding, v.node_key AS node_key,
            v.project_key AS project_key, v.author_key AS author_key
     FROM memories m CROSS JOIN memories_vec v ON v.id = m.id
     WHERE m.rid > ? AND m.tier != 'cold' ORDER BY m.rid LIMIT 1000`,
  );
  const insert = db.prepare<[string, Buffer, string, string, string, Buffer]>(
    `INSERT INTO ${BIT_TABLE} (id, embedding, node_key, project_key, author_key, rescore)
     VALUES (?, vec_bit(?), ?, ?, ?, ?)`,
  );
  let done = 0;
  let after = -Infinity;
  for (;;) {
    const rows = page.all(after);
    if (rows.length === 0) break;
    for (const r of rows) {
      const v = new Int8Array(r.embedding.buffer, r.embedding.byteOffset, r.embedding.byteLength);
      insert.run(r.id, binaryCode(v), r.node_key, r.project_key, r.author_key, r.embedding);
      done++;
      after = r.rid;
    }
  }
  return done;
}

/** Drops the binary index; the int8 index alone answers dense queries again. */
export function dropBinaryIndex(db: Database): void {
  db.exec(`DROP TABLE IF EXISTS ${BIT_TABLE}`);
}

/**
 * Which dense index a store uses: `auto` builds the binary one at `BINARY_AUTO_THRESHOLD`;
 * `rabitq` the RaBitQ one (CON-25).
 */
export type VectorIndex = 'auto' | 'int8' | 'binary' | 'rabitq';

/** The values `vectorIndex` takes. */
export const VECTOR_INDEXES: readonly VectorIndex[] = ['auto', 'int8', 'binary', 'rabitq'];

/**
 * What a migrating open does to the binary index for `want`: build it (`binary`, or `auto` with
 * at least `threshold` searchable vectors and no RaBitQ index), drop it (`int8`, `rabitq`), or
 * nothing. `auto` never drops an index it built: a store that shrinks below the threshold keeps it.
 */
export function binaryIndexPlan(
  db: Database,
  want: VectorIndex,
  threshold = BINARY_AUTO_THRESHOLD,
): 'build' | 'drop' | 'keep' {
  const has = hasBinaryIndex(db);
  if (want === 'int8' || want === 'rabitq') return has ? 'drop' : 'keep';
  if (has) return 'keep';
  if (want === 'binary') return 'build';
  if (hasRabitqIndex(db)) return 'keep';
  // `max(rid)` bounds the count from above in one index lookup; most stores stop there.
  const rows = db.prepare<[], { n: number | null }>('SELECT max(rid) AS n FROM memories').get();
  if ((rows?.n ?? 0) < threshold) return 'keep';
  return searchableVectors(db) >= threshold ? 'build' : 'keep';
}

/**
 * What a migrating open does to the RaBitQ index for `want`: start building it (`rabitq`; the
 * open goes on with the build after the migration, in batches), drop it (`int8`, `binary`), or
 * nothing (`auto` keeps one that exists and never builds one). No open rebuilds it: recentring a
 * store that has outgrown its centroid is `oort reindex` (`reindexSqliteStore`).
 */
export function rabitqIndexPlan(db: Database, want: VectorIndex): 'build' | 'drop' | 'keep' {
  const has = hasRabitqIndex(db);
  if (want === 'int8' || want === 'binary') return has ? 'drop' : 'keep';
  return !has && want === 'rabitq' ? 'build' : 'keep';
}

/**
 * The spatial index (schema version 5): the box each memory with coordinates covers, keyed by the
 * memory's `rid`, with `map_key` (`[mapId, frame]`) as an auxiliary column. A pose without z
 * spans all of z. R*Tree stores 32-bit floats rounded outward, so a box query never misses a
 * match; the store checks the exact distance afterwards.
 */
export const PLACE_TABLE = 'memories_place';

function placeTable(): string {
  return `CREATE VIRTUAL TABLE IF NOT EXISTS ${PLACE_TABLE} USING rtree(
        rid, min_x, max_x, min_y, max_y, min_z, max_z, +map_key TEXT
      )`;
}

/**
 * Creates the spatial index and fills it from the stored places: a version 5 store whose index
 * went missing gets back every memory with coordinates, not an empty index that `near` would
 * read as "nothing here". Each place is checked with core's `checkPlace`, as a write is: one that
 * does not parse or does not check (a crafted or damaged copy, say a negative size) is left out,
 * so `near` never finds it, instead of failing the open. Their number is logged.
 */
function rebuildPlaceIndex(db: Database, log: ((message: string) => void) | undefined): void {
  db.exec(placeTable());
  const insert = db.prepare(
    `INSERT INTO ${PLACE_TABLE} (rid, min_x, max_x, min_y, max_y, min_z, max_z, map_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const rows = db
    .prepare<[], { rid: number; place: string }>(
      'SELECT rid, place FROM memories WHERE place IS NOT NULL',
    )
    .all(); // read first: better-sqlite3 cannot write while a statement iterates
  let skipped = 0;
  for (const { rid, place } of rows) {
    let b: ReturnType<typeof placeBox>;
    try {
      b = placeBox(checkPlace(JSON.parse(place)));
    } catch {
      skipped++;
      continue;
    }
    if (b !== undefined) {
      insert.run(rid, b.minX, b.maxX, b.minY, b.maxY, b.minZ, b.maxZ, b.mapKey);
    }
  }
  if (skipped > 0) {
    log?.(
      `sqlite store: ${skipped} stored ${skipped === 1 ? 'place' : 'places'} failed the place check and ${skipped === 1 ? 'is' : 'are'} not searchable by near`,
    );
  }
}

/**
 * FTS5 tokenizer. The store indexes pre-tokenised text (core's `tokenizeLexical` joined by
 * spaces), so `-`, `_` and `.` must stay token characters here and case-folding is the only other
 * normalisation. `M*` keeps combining marks inside tokens, as core's tokeniser v2 does: without it
 * FTS5 would split `हिंदी` or `ใช้` again at their vowel signs. Oort Cloud declares the same string.
 */
export const FTS_TOKENIZE = `unicode61 remove_diacritics 0 categories 'L* N* Co M*' tokenchars '-_.'`;

/** The declaration of schema versions 1 to 3, for tokeniser v1's index. */
export const FTS_TOKENIZE_V1 = `unicode61 remove_diacritics 0 tokenchars '-_.'`;

/**
 * The lexical index's table at schema version 4. It has a new name so that an older Oort still
 * running against the store (an MCP server or daemon started before the upgrade) fails loudly on
 * its next write, `no such table: memories_fts`, instead of indexing tokeniser v1's tokens where
 * no version 2 query would find them.
 */
export const FTS_TABLE = 'memories_fts2';
/** The table of schema versions 1 to 3. */
export const FTS_TABLE_V1 = 'memories_fts';

/**
 * The exact strings each memory's lexical index row was written with (schema version 9,
 * CON-159): `rid`, then `text`, `stub` and `entities` as the index got them (core's
 * `tokenizeLexical` joined by spaces; `text` empty for a cold memory). A contentless FTS5 table
 * removes a row only when it is handed the values it was indexed with, byte for byte; tokenising
 * the stored text again could give other tokens under another ICU, Unicode or tokeniser version,
 * and then leave the old terms behind. So every delete and rewrite reads them from here.
 */
export const FTS_VALUES_TABLE = 'memories_indexed';

/**
 * A stored row's entities, read the way `migrateV7toV8` reads them: JSON that does not parse,
 * or is not an array, is no entities, and anything in it that is not a string is left out. The
 * lexical index is always written from this, so a damaged row never fails a write or a rebuild.
 */
export function rowEntities(json: string): string[] {
  let entities: unknown;
  try {
    entities = JSON.parse(json);
  } catch {
    return [];
  }
  return Array.isArray(entities) ? entities.filter((e): e is string => typeof e === 'string') : [];
}

/** Which address fields each level has; anything else is NULL. Mirrors core's `Address` union. */
const LEVEL_CHECK = `CHECK (
  coalesce(length(org_id), 0) > 0 AND coalesce(length(author_agent_id), 0) > 0 AND (
    (level = 'user' AND coalesce(length(customer_id), 0) > 0
      AND agent_id IS NULL AND hive_id IS NULL AND run_id IS NULL)
    OR (level = 'agent' AND coalesce(length(agent_id), 0) > 0
      AND customer_id IS NULL AND hive_id IS NULL AND run_id IS NULL)
    OR (level = 'agent-user' AND coalesce(length(agent_id), 0) > 0 AND coalesce(length(customer_id), 0) > 0
      AND hive_id IS NULL AND run_id IS NULL)
    OR (level = 'run' AND coalesce(length(agent_id), 0) > 0 AND coalesce(length(run_id), 0) > 0
      AND (customer_id IS NULL OR length(customer_id) > 0) AND hive_id IS NULL)
    OR (level = 'hive' AND coalesce(length(hive_id), 0) > 0
      AND customer_id IS NULL AND agent_id IS NULL AND run_id IS NULL)
  ))`;

/** The memory columns after the address, the same in both versions. */
const BODY_COLUMNS = `type TEXT NOT NULL,
        text TEXT NOT NULL,
        stub TEXT NOT NULL,
        entities TEXT NOT NULL,
        salience REAL NOT NULL,
        pinned INTEGER NOT NULL,
        tier TEXT NOT NULL,
        access_log TEXT NOT NULL,
        valid_from TEXT NOT NULL,
        valid_to TEXT,
        expired_at TEXT,
        end_reason TEXT,
        last_confirmed_at TEXT,
        supersedes TEXT,
        superseded_by TEXT,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL`;

const BODY = [
  'type',
  'text',
  'stub',
  'entities',
  'salience',
  'pinned',
  'tier',
  'access_log',
  'valid_from',
  'valid_to',
  'expired_at',
  'end_reason',
  'last_confirmed_at',
  'supersedes',
  'superseded_by',
  'source',
  'created_at',
  'updated_at',
].join(', ');

/**
 * Version 2 `memories`: one column per Memory field except embedding (in memories_vec). Version 3
 * is the same table plus `judgment` (`withJudgment`), version 5 also `place` and `place_node`
 * (`withPlace`); a new store gets both directly.
 */
function memoriesV2(table: string, withJudgment = false, withPlace = false): string {
  return `CREATE TABLE ${table} (
        rid INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        level TEXT NOT NULL,
        org_id TEXT NOT NULL,
        customer_id TEXT,
        agent_id TEXT,
        hive_id TEXT,
        run_id TEXT,
        project_id TEXT,
        scope_extra TEXT,
        author_agent_id TEXT NOT NULL,
        author_account_ref TEXT,
        provenance TEXT,
        ${BODY_COLUMNS},${withJudgment ? '\n        judgment TEXT,' : ''}${withPlace ? '\n        place TEXT,\n        place_node TEXT,' : ''}
        ${LEVEL_CHECK}
      )`;
}

function memoriesV1(table: string): string {
  return `CREATE TABLE ${table} (
        rid INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        org_id TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        project_id TEXT,
        scope_extra TEXT,
        ${BODY_COLUMNS}
      )`;
}

const INDEXES_V2 = `
  CREATE INDEX IF NOT EXISTS memories_node
    ON memories (org_id, level, customer_id, agent_id, hive_id, run_id, project_id);
  CREATE INDEX IF NOT EXISTS memories_tier ON memories (tier);
  CREATE INDEX IF NOT EXISTS memories_updated_at ON memories (updated_at);`;

const INDEXES_V1 = `
  CREATE INDEX IF NOT EXISTS memories_scope
    ON memories (org_id, customer_id, agent_id, project_id);
  CREATE INDEX IF NOT EXISTS memories_tier ON memories (tier);
  CREATE INDEX IF NOT EXISTS memories_updated_at ON memories (updated_at);`;

/**
 * Version 2: `node_key` partitions by node (core's `nodeKey`, a JSON tuple
 * compared whole); `project_key`, `author_key` and `tier` are metadata
 * columns, so KNN filters on them before taking k.
 */
function vecV2(dimension: number): string {
  return `CREATE VIRTUAL TABLE memories_vec USING vec0(
        id TEXT PRIMARY KEY,
        embedding int8[${dimension}] distance_metric=cosine,
        node_key TEXT PARTITION KEY,
        project_key TEXT,
        author_key TEXT,
        tier TEXT
      )`;
}

/** Version 1: `scope_key` partitions by (org, customer, agent). */
function vecV1(dimension: number): string {
  return `CREATE VIRTUAL TABLE memories_vec USING vec0(
        id TEXT PRIMARY KEY,
        embedding int8[${dimension}] distance_metric=cosine,
        scope_key TEXT PARTITION KEY,
        project_key TEXT,
        tier TEXT
      )`;
}

const exists = (db: Database, name: string): boolean =>
  db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(name) !== undefined;

/** The vec0 partition of a Planet memory (the only level a version 1 store holds). */
export function planetNodeKey(orgId: string, customerId: string): string {
  const node: NodeRef = { level: 'user', orgId, customerId };
  return nodeKey(node);
}

/** The vec0 partition of a version 1 store: (org, customer, agent). */
function scopeKeyV1(orgId: string, customerId: string, agentId: string): string {
  return JSON.stringify([orgId, customerId, agentId]);
}

/**
 * Every vec row with its memory's address, in the order vec0 scans them
 * (chunk, then offset, from its `_rowids` shadow table when present), so a
 * rebuilt partition keeps the old order and KNN ties break as before.
 */
function vecRows(db: Database, authorColumn: 'agent_id' | 'author_agent_id') {
  const order = exists(db, 'memories_vec_rowids')
    ? `LEFT JOIN memories_vec_rowids r ON r.id = v.id ORDER BY r.chunk_id, r.chunk_offset, m.rid`
    : 'ORDER BY m.rid';
  return db
    .prepare<
      [],
      {
        id: string;
        embedding: Buffer;
        project_key: string;
        tier: string;
        org_id: string;
        customer_id: string;
        author: string;
      }
    >(
      `SELECT v.id AS id, v.embedding AS embedding, v.project_key AS project_key, v.tier AS tier,
              m.org_id AS org_id, m.customer_id AS customer_id, m.${authorColumn} AS author
       FROM memories_vec v JOIN memories m ON m.id = v.id
       ${order}`,
    )
    .all();
}

/**
 * Version 1 to 2, inside the caller's transaction: rebuilds `memories` with
 * the address columns (every row becomes the owner's Planet; `agent_id` moves
 * to `author_agent_id`), keeping every `rid` so the FTS rows still match, and
 * rebuilds `memories_vec` partitioned by node. Cursors, the FTS index and the
 * cold index are untouched.
 */
export function migrateV1toV2(db: Database, dimension: number): void {
  db.exec(memoriesV2('memories_v2'));
  db.exec(`INSERT INTO memories_v2 (rid, id, level, org_id, customer_id, agent_id, hive_id, run_id,
             project_id, scope_extra, author_agent_id, author_account_ref, provenance, ${BODY})
           SELECT rid, id, 'user', org_id, customer_id, NULL, NULL, NULL,
             project_id, scope_extra, agent_id, NULL, NULL, ${BODY}
           FROM memories ORDER BY rid`);
  const vec = vecRows(db, 'agent_id');
  db.exec('DROP TABLE memories');
  db.exec('ALTER TABLE memories_v2 RENAME TO memories');
  db.exec(INDEXES_V2);
  db.exec('DROP TABLE memories_vec');
  db.exec(vecV2(dimension));
  const insert = db.prepare<[string, Buffer, string, string, string, string]>(
    `INSERT INTO memories_vec (id, embedding, node_key, project_key, author_key, tier)
     VALUES (?, vec_int8(?), ?, ?, ?, ?)`,
  );
  for (const r of vec) {
    // A version 1 row's agent_id is its author.
    insert.run(
      r.id,
      r.embedding,
      planetNodeKey(r.org_id, r.customer_id),
      r.project_key,
      r.author,
      r.tier,
    );
  }
}

/**
 * Drops the lexical index and creates it again for tokeniser `version`: `memories_fts` with v1's
 * declaration for 1, `memories_fts2` (`FTS_TABLE`) with `FTS_TOKENIZE` for 2. Indexes every memory
 * again from its stored text, inside the caller's transaction: no vendor call, no vector touched.
 * A row's FTS rowid is its `rid`; a cold row indexes only its stub and entities, as the store
 * writes them. Records the tokeniser and ICU versions in `meta` (version 2), or removes them
 * (version 1, which older Oort versions do not know).
 *
 * `legacy` builds the index of schema versions 4 to 8 (and always for tokeniser 1): a
 * `contentless_delete` table and no `FTS_VALUES_TABLE`, for a downgrade. Otherwise it builds
 * version 9's (`createLexicalIndex`) and fills `FTS_VALUES_TABLE` with the same strings.
 *
 * BM25's row and token totals start again from the live rows. A long-lived contentless-delete
 * index never subtracts a rewritten row from them, so lexical scores shift once at the rebuild,
 * by the history the old index carried. That is accepted: carrying the history over would grow
 * without bound with every past rewrite.
 */
export function rebuildFts(
  db: Database,
  version: 1 | 2,
  icu = lexicalIcuVersion(),
  legacy = version === 1,
): number {
  const tokenize = tokenizerForVersion(version);
  const indexed = (text: string): string => tokenize(text).join(' ');
  const table = version === 1 ? FTS_TABLE_V1 : FTS_TABLE;
  db.exec(`DROP TABLE IF EXISTS ${FTS_TABLE_V1}`);
  db.exec(`DROP TABLE IF EXISTS ${FTS_TABLE}`);
  db.exec(`DROP TABLE IF EXISTS ${FTS_VALUES_TABLE}`);
  if (legacy) db.exec(ftsTable(version === 1 ? FTS_TOKENIZE_V1 : FTS_TOKENIZE, table));
  else createLexicalIndex(db);
  const ftsInsert = db.prepare<[number, string, string, string]>(
    `INSERT INTO ${table} (rowid, text, stub, entities) VALUES (?, ?, ?, ?)`,
  );
  const valuesInsert = legacy
    ? undefined
    : db.prepare<[number, string, string, string]>(
        `INSERT INTO ${FTS_VALUES_TABLE} (rid, text, stub, entities) VALUES (?, ?, ?, ?)`,
      );
  const insert = (rid: number, text: string, stub: string, entities: string): void => {
    ftsInsert.run(rid, text, stub, entities);
    valuesInsert?.run(rid, text, stub, entities);
  };
  // Paged by rid: better-sqlite3 cannot write while a statement is still iterating.
  const page = db.prepare<
    [number],
    { rid: number; tier: string; text: string; stub: string; entities: string }
  >('SELECT rid, tier, text, stub, entities FROM memories WHERE rid > ? ORDER BY rid LIMIT 1000');
  let n = 0;
  let after = -Infinity;
  for (;;) {
    const rows = page.all(after);
    if (rows.length === 0) break;
    for (const r of rows) {
      const entities = rowEntities(r.entities);
      insert(
        r.rid,
        r.tier === 'cold' ? '' : indexed(r.text),
        indexed(r.stub),
        indexed(entities.join(' ')),
      );
      n++;
      after = r.rid;
    }
  }
  // One segment: the rebuild leaves the index as compact as a fresh one, and merges nothing later.
  db.exec(`INSERT INTO ${table} (${table}) VALUES ('optimize')`);
  if (version === 2) recordLexical(db, icu);
  else db.exec("DELETE FROM meta WHERE key IN ('lexical_version', 'lexical_icu')");
  return n;
}

function recordLexical(db: Database, icu = lexicalIcuVersion()): void {
  const put = db.prepare(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  );
  put.run('lexical_version', String(LEXICAL_VERSION));
  // The major only: Node versions that share it segment alike, and do not rewrite it in turn.
  put.run('lexical_icu', icuMajor(icu)?.toString() ?? '');
}

/**
 * The lexical index of schema versions 1 to 8: contentless (content = '', contentless_delete = 1),
 * so a row is deleted by its rowid alone. Nothing syncs it automatically: the store
 * inserts and deletes every row explicitly, in the same transaction as the memories write, and
 * keeps rowid = memories.rid. It indexes core's tokenizeLexical output joined by spaces (so token
 * boundaries match the in-memory store), and an empty text column for cold rows so they match
 * lexically only through stub and entities. An external content table (content = memories)
 * cannot express either.
 *
 * A contentless-delete table records a deleted row as a tombstone, and FTS5's `secure-delete`
 * cannot apply to it: the row's terms stay in the index's segments until they merge. Version 9
 * replaces it (`createLexicalIndex`).
 */
function ftsTable(tokenize: string, table: string): string {
  return `CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING fts5(
        text, stub, entities,
        content = '', contentless_delete = 1,
        tokenize = "${tokenize}"
      )`;
}

/**
 * The lexical index of schema version 9 (CON-159), with `FTS_VALUES_TABLE` beside it, both
 * empty. A plain contentless table (content = '', no `contentless_delete`): the store deletes a
 * row with FTS5's `'delete'` command, handing it the strings the row was indexed with (read from
 * `FTS_VALUES_TABLE`), so FTS5 knows the row's terms and, with its persistent `secure-delete`
 * option on, removes them from the index's pages at once instead of leaving a tombstone. Like
 * version 8's, it is written explicitly in the memories write's transaction, rowid = rid, from
 * core's tokeniser output, with an empty text column for cold rows.
 */
function createLexicalIndex(db: Database): void {
  db.exec(`CREATE VIRTUAL TABLE ${FTS_TABLE} USING fts5(
        text, stub, entities,
        content = '',
        tokenize = "${FTS_TOKENIZE}"
      )`);
  db.exec(`INSERT INTO ${FTS_TABLE} (${FTS_TABLE}, rank) VALUES ('secure-delete', 1)`);
  db.exec(`CREATE TABLE ${FTS_VALUES_TABLE} (
        rid INTEGER PRIMARY KEY,
        text TEXT NOT NULL,
        stub TEXT NOT NULL,
        entities TEXT NOT NULL
      )`);
}

/**
 * Whether the lexical index is version 9's: no `contentless_delete`, declared with the current
 * `FTS_TOKENIZE` (the tokenizer each connection's scratch table for deleted terms uses), FTS5's
 * `secure-delete` on (without it a delete leaves the row's terms in the index), and its values
 * table.
 */
function isLexicalIndexV9(db: Database): boolean {
  const sql = db
    .prepare<[string], { sql: string | null }>('SELECT sql FROM sqlite_master WHERE name = ?')
    .get(FTS_TABLE)?.sql;
  if (typeof sql !== 'string' || sql.includes('contentless_delete')) return false;
  if (!sql.includes(FTS_TOKENIZE)) return false;
  if (!exists(db, FTS_VALUES_TABLE) || !exists(db, `${FTS_TABLE}_config`)) return false;
  const secure = db
    .prepare<[], { v: unknown }>(`SELECT v FROM ${FTS_TABLE}_config WHERE k = 'secure-delete'`)
    .get();
  return Number(secure?.v) === 1;
}

/**
 * Version 3 to 4, inside the caller's transaction: the lexical index rebuilt with tokeniser v2.
 * It builds version 9's index directly: a store this old goes on up to 9 in the same transaction,
 * and `migrateV8toV9` then has nothing to rebuild.
 */
export function migrateV3toV4(db: Database): void {
  rebuildFts(db, 2);
}

/**
 * A version 4 store whose index is not the version 2 index of its memories: one a pre-release
 * build left under the old name (`memories_fts`), none at all, or an empty `memories_fts2` beside
 * stored memories. Rebuilt on the next migrating open; an open that may not migrate refuses.
 */
export function indexNeedsRepair(db: Database): boolean {
  if (exists(db, FTS_TABLE_V1) || !exists(db, FTS_TABLE)) return true;
  // Version 9's index, with its values table (CON-159).
  if (!isLexicalIndexV9(db)) return true;
  const empty = db.prepare(`SELECT rowid FROM ${FTS_TABLE} LIMIT 1`).get() === undefined;
  return empty && db.prepare('SELECT 1 FROM memories LIMIT 1').get() !== undefined;
}

/** An ICU version's major number, or undefined when it is empty or not a version at all. */
function icuMajor(v: string | undefined): number | undefined {
  const m = /^(\d+)(?:\.\d+)*$/.exec(v ?? '');
  return m === null ? undefined : Number(m[1]);
}

/** Each connection's answer to `holdsSegmentedText`: scanned at most once per open. */
const segmentedSeen = new WeakMap<Database, boolean>();

/**
 * Whether any memory's indexed text is in a dictionary-segmented script. Read only when needed,
 * and at most once per connection: the open's check and its schema transaction share the answer.
 */
function holdsSegmentedText(db: Database): boolean {
  const seen = segmentedSeen.get(db);
  if (seen !== undefined) return seen;
  const found = scanSegmentedText(db);
  segmentedSeen.set(db, found);
  return found;
}

function scanSegmentedText(db: Database): boolean {
  db.function('oort_segmented', { deterministic: true }, (t: unknown) =>
    typeof t === 'string' && hasSegmentedScript(t) ? 1 : 0,
  );
  return (
    db
      .prepare(
        `SELECT 1 FROM memories
         WHERE oort_segmented(text) OR oort_segmented(stub) OR oort_segmented(entities) LIMIT 1`,
      )
      .get() !== undefined
  );
}

/**
 * What a version 4 store's lexical index needs on a migrating open (design §5.2):
 *
 * - `rebuild`: it was built by another tokeniser version, or by an older ICU major while the
 *   store holds Thai, Lao, Khmer or Myanmar text (their word breaks come from ICU's
 *   dictionaries; nothing else changes with ICU). Only a newer major counts, so processes on two
 *   Node versions do not rebuild in turn.
 * - `record-icu`: nothing to rebuild, but the recorded ICU major is older (or unknown). An index
 *   recorded by a newer ICU is left as it is. Only the major is recorded.
 * - `unknown-icu`: this runtime reports no usable ICU version and the store holds segmented
 *   text, so drift cannot be checked. Never a rebuild.
 * - `current`: nothing to do.
 */
export function lexicalIndexState(
  db: Database,
  icu: string = lexicalIcuVersion(),
): 'rebuild' | 'record-icu' | 'unknown-icu' | 'current' {
  const get = db.prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?');
  if (get.get('lexical_version')?.value !== String(LEXICAL_VERSION)) return 'rebuild';
  if (indexNeedsRepair(db)) return 'rebuild';
  const now = icuMajor(icu);
  if (now === undefined) return holdsSegmentedText(db) ? 'unknown-icu' : 'current';
  // Recorded as a major (`78`), or as a full version by an earlier build (`78.3`).
  const was = icuMajor(get.get('lexical_icu')?.value);
  if (was === now) return 'current';
  // Built by a newer ICU (another Node on this machine): leave it, and its record, alone.
  if (was !== undefined && now < was) return 'current';
  if (was !== undefined && now > was && holdsSegmentedText(db)) return 'rebuild';
  return 'record-icu';
}

/**
 * Version 4 to 5, inside the caller's transaction: adds the nullable `place` and `place_node`
 * columns and the empty spatial index. Nothing is rewritten.
 */
export function migrateV4toV5(db: Database): void {
  db.exec('ALTER TABLE memories ADD COLUMN place TEXT');
  db.exec('ALTER TABLE memories ADD COLUMN place_node TEXT');
  db.exec(placeTable());
}

/** How many memories carry a place (schema version 5). */
export function placeCount(db: Database): number {
  if (!hasColumn(db, 'memories', 'place')) return 0;
  return (
    db
      .prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM memories WHERE place IS NOT NULL')
      .get()?.n ?? 0
  );
}

/**
 * Version 5 back to 4, inside the caller's transaction: drops the spatial index and the place
 * columns. Refuses (throws) while any memory has a place: version 4 has nowhere to keep it.
 */
export function migrateV5toV4(db: Database): void {
  const n = placeCount(db);
  if (n > 0) {
    throw new Error(
      `sqlite store: ${n} ${n === 1 ? 'memory has a place' : 'memories have a place'}; schema version 4 cannot hold them`,
    );
  }
  db.exec(`DROP TABLE IF EXISTS ${PLACE_TABLE}`);
  db.exec('ALTER TABLE memories DROP COLUMN place_node');
  db.exec('ALTER TABLE memories DROP COLUMN place');
}

/**
 * Version 5 to 6, inside the caller's transaction: the writer guard. Nothing is rewritten; the
 * binary index is built afterwards only when the store asks for it (`binaryIndexPlan`).
 */
export function migrateV5toV6(db: Database): void {
  createWriterGuard(db);
}

/**
 * Version 6 back to 5, inside the caller's transaction: drops the binary index and the writer
 * guard. Version 5 has everything else: the int8 vectors were never moved.
 */
export function migrateV6toV5(db: Database): void {
  dropBinaryIndex(db);
  dropWriterGuard(db);
}

/**
 * Version 6 to 7, inside the caller's transaction: the guard triggers call `oort_writer_v7`.
 * Nothing is rewritten; the RaBitQ index is built afterwards only when the store asks for it
 * (`rabitqIndexPlan`).
 */
export function migrateV6toV7(db: Database): void {
  dropWriterGuard(db);
  createWriterGuard(db);
}

/**
 * The node key of a `memories` row (core's `nodeKey` of its address without the project), from
 * its address columns.
 */
export function nodeKeyOfColumns(r: {
  level: string;
  org_id: string;
  customer_id: string | null;
  agent_id: string | null;
  hive_id: string | null;
  run_id: string | null;
}): string {
  const n: Record<string, string> = { level: r.level, orgId: r.org_id };
  if (r.customer_id !== null) n['customerId'] = r.customer_id;
  if (r.agent_id !== null) n['agentId'] = r.agent_id;
  if (r.hive_id !== null) n['hiveId'] = r.hive_id;
  if (r.run_id !== null) n['runId'] = r.run_id;
  return nodeKey(n as unknown as NodeRef);
}

/**
 * The `node_id` of `key` in `nodes`, added when it is new. A node's row is deleted with the
 * node's last memory (`forget`), so a node that gets a memory again gets a new `node_id`.
 */
export function nodeIdOf(db: Database, key: string): number {
  const found = db
    .prepare<[string], { node_id: number }>(`SELECT node_id FROM ${NODE_TABLE} WHERE node_key = ?`)
    .get(key);
  if (found !== undefined) return found.node_id;
  return Number(
    db.prepare<[string]>(`INSERT INTO ${NODE_TABLE} (node_key) VALUES (?)`).run(key)
      .lastInsertRowid,
  );
}

/**
 * The tables, columns and indexes of version 8 (design §4). Plain `CREATE`: a table already in
 * the way fails the migration, which then changes nothing.
 *
 * - `memory_links` is keyed `(kind, a_rid, b_rid)`, `a_rid < b_rid` for undirected kinds; the
 *   index on `a_rid` lets `forget` cascade without a scan (the key starts with `kind`).
 * - `asserted_by` and `agent_id` are set on `explicit` and `blocked` rows only; `access_log` on
 *   `recalledWith` rows only. No row holds text.
 */
function createLinkSchema(db: Database): void {
  db.exec(`
    ALTER TABLE memories ADD COLUMN session_id TEXT;
    ALTER TABLE memories ADD COLUMN episode_seq INTEGER;
    CREATE TABLE ${NODE_TABLE} (
      node_id  INTEGER PRIMARY KEY,
      node_key TEXT    NOT NULL UNIQUE
    );
    CREATE TABLE ${ENTITY_TABLE} (
      node_id    INTEGER NOT NULL REFERENCES ${NODE_TABLE}(node_id),
      entity_key TEXT    NOT NULL,
      memory_rid INTEGER NOT NULL REFERENCES memories(rid) ON DELETE CASCADE,
      PRIMARY KEY (node_id, entity_key, memory_rid)
    ) WITHOUT ROWID;
    CREATE INDEX memory_entities_rid ON ${ENTITY_TABLE} (memory_rid);
    CREATE TABLE ${LINK_TABLE} (
      kind        TEXT    NOT NULL
                  CHECK (kind IN ('recalledWith', 'distilledFrom', 'explicit', 'blocked')),
      node_id     INTEGER NOT NULL REFERENCES ${NODE_TABLE}(node_id),
      a_rid       INTEGER NOT NULL REFERENCES memories(rid) ON DELETE CASCADE,
      b_rid       INTEGER NOT NULL REFERENCES memories(rid) ON DELETE CASCADE,
      access_log  TEXT,
      asserted_by TEXT CHECK (asserted_by IN ('user', 'agent')),
      agent_id    TEXT,
      created_at  TEXT    NOT NULL,
      PRIMARY KEY (kind, a_rid, b_rid),
      CHECK (a_rid <> b_rid)
    ) WITHOUT ROWID;
  `);
  ensureLinkIndexes(db);
}

/**
 * The indexes the link reads rely on (CON-149). Each read at recall is one range of one of
 * these, which `link-plans.test.ts` holds the query planner to:
 *
 * - `memories_episode` leads with the node's columns, so a session's turns are found inside one
 *   node and rows another node wrote under the same session id are never visited (the session id
 *   comes from the writer). Only memories with a session are in it.
 * - `memory_links_a` and `memory_links_b` find one memory's links of one kind and one asserter
 *   from either end (each also holds the key's other columns), so explicit links asserted by
 *   `user` and by `agent` are read, and bounded, apart. `memory_links_a` also serves the cascade
 *   on `forget`.
 * - `memory_links_by` answers "is any explicit link asserted by `user`" with one probe.
 */
export const LINK_INDEXES: readonly { name: string; sql: string }[] = [
  {
    name: 'memories_episode',
    sql: `CREATE INDEX memories_episode ON memories (level, org_id, customer_id, agent_id, hive_id, run_id, session_id, episode_seq) WHERE session_id IS NOT NULL`,
  },
  {
    name: 'memory_links_a',
    sql: `CREATE INDEX memory_links_a ON ${LINK_TABLE} (a_rid, kind, asserted_by)`,
  },
  {
    name: 'memory_links_b',
    sql: `CREATE INDEX memory_links_b ON ${LINK_TABLE} (b_rid, kind, asserted_by)`,
  },
  {
    name: 'memory_links_by',
    sql: `CREATE INDEX memory_links_by ON ${LINK_TABLE} (kind, asserted_by)`,
  },
];

const indexSql = (db: Database, name: string): string | undefined =>
  db
    .prepare<[string], { sql: string | null }>(
      `SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`,
    )
    .get(name)?.sql ?? undefined;

/** True when a link index is missing or was created with another definition (an earlier build). */
export function linkIndexesOutdated(db: Database): boolean {
  if (!exists(db, LINK_TABLE)) return false;
  return LINK_INDEXES.some((i) => indexSql(db, i.name) !== i.sql);
}

/**
 * Creates each link index, replacing one an earlier build of schema version 8 created with
 * another definition. Changes nothing when they are current, so it runs on every open that may
 * migrate. No row is rewritten.
 */
export function ensureLinkIndexes(db: Database): void {
  for (const i of LINK_INDEXES) {
    if (indexSql(db, i.name) === i.sql) continue;
    db.exec(`DROP INDEX IF EXISTS ${i.name}; ${i.sql};`);
  }
}

/**
 * Version 7 to 8, inside the caller's transaction (CON-148): the guard triggers call
 * `oort_writer_v8`, the link schema is created, and it is filled from the stored rows only:
 *
 * - `nodes` from every non-hive memory's node;
 * - `memory_entities` from each current memory's `entities` (not expired, not superseded, not at
 *   level `hive`), normalised as core's `entityKeys`; a row whose JSON does not parse has none;
 * - `session_id` from `source.sessionId` (a non-empty string, not at level `hive`), and
 *   `episode_seq` by creation order within its node and session, the facts of one `turnRef`
 *   sharing a number.
 *
 * No link row exists before version 8, so none is written. Nothing else changes.
 */
export function migrateV7toV8(db: Database): void {
  // Version 8's guard goes on at the end: this connection defines only the current version's
  // function, and the backfill below writes `memories`.
  dropWriterGuard(db);
  createLinkSchema(db);
  const nodeIds = new Map<string, number>();
  const nodeId = (key: string): number => {
    let id = nodeIds.get(key);
    if (id === undefined) {
      id = nodeIdOf(db, key);
      nodeIds.set(key, id);
    }
    return id;
  };
  const page = db.prepare<
    [number],
    {
      rid: number;
      level: string;
      org_id: string;
      customer_id: string | null;
      agent_id: string | null;
      hive_id: string | null;
      run_id: string | null;
      entities: string;
    }
  >(
    `SELECT rid, level, org_id, customer_id, agent_id, hive_id, run_id, entities FROM memories
     WHERE rid > ? AND level != 'hive' AND expired_at IS NULL AND superseded_by IS NULL
     ORDER BY rid LIMIT 1000`,
  );
  const insert = db.prepare<[number, string, number]>(
    `INSERT OR IGNORE INTO ${ENTITY_TABLE} (node_id, entity_key, memory_rid) VALUES (?, ?, ?)`,
  );
  // Paged by rid: better-sqlite3 cannot write while a statement iterates.
  let after = -Infinity;
  for (;;) {
    const rows = page.all(after);
    if (rows.length === 0) break;
    for (const r of rows) {
      after = r.rid;
      let entities: unknown;
      try {
        entities = JSON.parse(r.entities);
      } catch {
        continue;
      }
      if (!Array.isArray(entities)) continue;
      const keys = entityKeys(entities.filter((e): e is string => typeof e === 'string'));
      if (keys.length === 0) continue;
      const id = nodeId(nodeKeyOfColumns(r));
      for (const k of keys) insert.run(id, k, r.rid);
    }
  }
  db.exec(`
    UPDATE memories SET session_id = json_extract(source, '$.sessionId')
    WHERE level != 'hive' AND json_valid(source)
      AND json_type(source, '$.sessionId') = 'text' AND json_extract(source, '$.sessionId') != '';
    WITH g AS (
      SELECT rid, level, org_id, customer_id, agent_id, hive_id, run_id, session_id, created_at,
        CASE WHEN json_type(source, '$.turnRef') = 'text'
          THEN 't:' || json_extract(source, '$.turnRef') ELSE 'r:' || rid END AS turn
      FROM memories WHERE session_id IS NOT NULL
    ), s AS (
      SELECT g.*,
        min(created_at) OVER w AS turn_at,
        min(rid) OVER w AS turn_rid
      FROM g
      WINDOW w AS (PARTITION BY level, org_id, customer_id, agent_id, hive_id, run_id, session_id, turn)
    ), r AS (
      SELECT rid, dense_rank() OVER (
        PARTITION BY level, org_id, customer_id, agent_id, hive_id, run_id, session_id
        ORDER BY turn_at, turn_rid
      ) AS seq FROM s
    )
    UPDATE memories SET episode_seq = r.seq FROM r WHERE memories.rid = r.rid;
  `);
  for (const r of db
    .prepare<[], Parameters<typeof nodeKeyOfColumns>[0]>(
      `SELECT DISTINCT level, org_id, customer_id, agent_id, hive_id, run_id FROM memories
       WHERE level != 'hive'`,
    )
    .all()) {
    nodeId(nodeKeyOfColumns(r));
  }
  createWriterGuard(db, WRITER_GUARD_V8);
}

/** How many link rows version 7 cannot hold, and nothing could rebuild: explicit, distilled, blocks. */
export function linkRowsKept(db: Database): number {
  if (!exists(db, LINK_TABLE)) return 0;
  return (
    db
      .prepare<[], { n: number }>(
        `SELECT count(*) AS n FROM ${LINK_TABLE} WHERE kind IN ('explicit', 'distilledFrom', 'blocked')`,
      )
      .get()?.n ?? 0
  );
}

/** The refusal of a downgrade below version 8 while `n` such link rows exist. */
export function linkRowsError(n: number, to: number): Error {
  return new Error(
    `sqlite store: ${n} ${n === 1 ? 'link' : 'links'} (explicit, distilledFrom or blocked); schema version ${to} cannot hold them. To delete every link and block and go down anyway, pass dropLinks: true to downgradeSqliteStore (its copy of the store, taken first, keeps them)`,
  );
}

/**
 * Version 8 back to 7, inside the caller's transaction: drops the link schema and puts the
 * version 7 guard back. Refuses (throws) while any explicit, distilledFrom or blocked row exists:
 * none can be rebuilt, and dropping a block would bring back a pair someone removed. Learned
 * `recalledWith` rows are dropped (they are learned again). `dropLinks` says the caller means to
 * lose every link and block: then nothing is refused.
 */
export function migrateV8toV7(db: Database, dropLinks = false): void {
  const n = dropLinks ? 0 : linkRowsKept(db);
  if (n > 0) throw linkRowsError(n, 7);
  db.exec(`
    DROP TABLE IF EXISTS ${LINK_TABLE};
    DROP TABLE IF EXISTS ${ENTITY_TABLE};
    DROP TABLE IF EXISTS ${NODE_TABLE};
    DROP INDEX IF EXISTS memories_episode;
    ALTER TABLE memories DROP COLUMN episode_seq;
    ALTER TABLE memories DROP COLUMN session_id;
  `);
  dropWriterGuard(db);
  createWriterGuard(db, WRITER_GUARD_V7);
}

/**
 * Version 8 to 9, inside the caller's transaction (CON-159): the guard triggers call
 * `oort_writer_v9`, and the lexical index is rebuilt as version 9's, with `FTS_VALUES_TABLE`
 * filled from the stored rows. Returns how many memories it indexed: none when the index already
 * is version 9's (`migrateV3toV4` built it in the same transaction).
 */
export function migrateV8toV9(db: Database, icu = lexicalIcuVersion()): number {
  dropWriterGuard(db);
  createWriterGuard(db, WRITER_GUARD_V9);
  return isLexicalIndexV9(db) ? 0 : rebuildFts(db, 2, icu);
}

/**
 * Version 9 back to 8, inside the caller's transaction: the lexical index rebuilt as version 8's
 * (`contentless_delete`, no `FTS_VALUES_TABLE`), and version 8's guard put back. Nothing else
 * changes; version 8 can hold everything version 9 can. `rebuild: false` only drops
 * `FTS_VALUES_TABLE`, for a downgrade on below version 4, which rebuilds the index itself.
 */
export function migrateV9toV8(db: Database, rebuild = true): void {
  if (rebuild) rebuildFts(db, 2, lexicalIcuVersion(), true);
  else db.exec(`DROP TABLE IF EXISTS ${FTS_VALUES_TABLE}`);
  dropWriterGuard(db);
  createWriterGuard(db, WRITER_GUARD_V8);
}

/**
 * An occurrence at most this many days long is short: a day, a week, a month, a weekend. The
 * range read looks for short ones only from this long before the range, and for the few long
 * ones (a season, a year, "the past few months") from `MAX_OCCURRENCE_DAYS` before it.
 */
export const SHORT_OCCURRENCE_DAYS = 32;

/**
 * A memory's occurrence rows: each interval in epoch ms, 1 when the text stated it (not the
 * `mention` day), and 1 when it is longer than `SHORT_OCCURRENCE_DAYS`. Invalid or missing JSON
 * gives none.
 */
export function occurrenceRows(
  json: string | null,
): { from: number; to: number; stated: number; long: number }[] {
  if (json === null) return [];
  try {
    return checkOccurrences(JSON.parse(json)).map((o) => {
      const from = Date.parse(o.from);
      const to = Date.parse(o.to);
      return {
        from,
        to,
        stated: o.source === 'mention' ? 0 : 1,
        long: to - from > SHORT_OCCURRENCE_DAYS * DAY_MS ? 1 : 0,
      };
    });
  } catch {
    return [];
  }
}

/**
 * The event-time schema of version 10. `memory_occurred_from` leads with `long`, then the start,
 * so a read for a range is two index ranges: short occurrences that start in
 * [from - SHORT_OCCURRENCE_DAYS, to), and long ones (never longer than `MAX_OCCURRENCE_DAYS`)
 * that start in [from - MAX_OCCURRENCE_DAYS, to). A read for one day walks a month of rows, not a
 * year of them.
 */
function createOccurrenceSchema(db: Database): void {
  db.exec(`
    ALTER TABLE memories ADD COLUMN occurred TEXT;
    CREATE TABLE ${OCCURRED_TABLE} (
      memory_rid INTEGER NOT NULL REFERENCES memories(rid) ON DELETE CASCADE,
      from_ms    INTEGER NOT NULL,
      to_ms      INTEGER NOT NULL,
      stated     INTEGER NOT NULL CHECK (stated IN (0, 1)),
      long       INTEGER NOT NULL CHECK (long IN (0, 1)),
      CHECK (to_ms > from_ms)
    );
    CREATE INDEX memory_occurred_from ON ${OCCURRED_TABLE} (long, from_ms, to_ms, stated, memory_rid);
    CREATE INDEX memory_occurred_rid ON ${OCCURRED_TABLE} (memory_rid);
  `);
}

/** A refined memory's text was last rewritten when it was last updated, not when it was made. */
function rewrittenAt(row: { created_at: string; updated_at: string; source: string }): number {
  try {
    const decisions = (JSON.parse(row.source) as { decisions?: unknown }).decisions;
    const refined =
      Array.isArray(decisions) &&
      decisions.some(
        (d: { stage?: unknown; question?: unknown }) =>
          d?.stage === 'refine' && d?.question === 'previous-text',
      );
    if (refined) {
      const t = Date.parse(row.updated_at);
      if (Number.isFinite(t)) return t;
    }
  } catch {
    // An unreadable source: the time it was made.
  }
  return Date.parse(row.created_at);
}

/**
 * Version 9 to 10, inside the caller's transaction: the guard triggers call
 * `oort_writer_v10`, the event-time schema is created, and it is filled from the stored rows:
 * each memory's occurrences are read from its text against the time the text was written (when
 * it was made, or for a refined memory when it was last updated), in UTC, as the write path reads
 * a turn against the turn's time. The turn's own UTC offset is not stored, so it is not used. A
 * text the reader fails on keeps only the day it was written; one with no readable time keeps
 * none. Returns how many memories it read.
 */
export function migrateV9toV10(db: Database): number {
  dropWriterGuard(db);
  createOccurrenceSchema(db);
  const page = db.prepare<
    [number],
    { rid: number; text: string; created_at: string; updated_at: string; source: string }
  >(
    `SELECT rid, text, created_at, updated_at, source FROM memories WHERE rid > ? ORDER BY rid LIMIT 1000`,
  );
  const set = db.prepare<[string, number]>('UPDATE memories SET occurred = ? WHERE rid = ?');
  const insert = db.prepare<[number, number, number, number, number]>(
    `INSERT INTO ${OCCURRED_TABLE} (memory_rid, from_ms, to_ms, stated, long) VALUES (?, ?, ?, ?, ?)`,
  );
  let after = -Infinity;
  let n = 0;
  // Paged by rid: better-sqlite3 cannot write while a statement iterates.
  for (;;) {
    const rows = page.all(after);
    if (rows.length === 0) break;
    for (const r of rows) {
      after = r.rid;
      const t = rewrittenAt(r);
      if (Number.isNaN(t)) continue;
      let json: string | undefined;
      try {
        json = JSON.stringify(occurrencesOf(r.text, new Date(t)));
      } catch {
        // One text the reader fails on must not keep the store from opening.
        try {
          json = JSON.stringify(occurrencesOf('', new Date(t)));
        } catch {
          json = undefined;
        }
      }
      if (json === undefined) continue;
      set.run(json, r.rid);
      for (const o of occurrenceRows(json)) insert.run(r.rid, o.from, o.to, o.stated, o.long);
      n++;
    }
  }
  createWriterGuard(db);
  return n;
}

/**
 * Version 10 back to 9, inside the caller's transaction: drops the event-time schema and puts
 * the version 9 guard back. Nothing is refused, but nothing of it is kept: going up again reads
 * event time anew from each memory's text, so what the text does not say (the turn's UTC offset,
 * `occurred` set by an SDK caller or a version 2 import) is lost.
 */
export function migrateV10toV9(db: Database): void {
  db.exec(`
    DROP TABLE IF EXISTS ${OCCURRED_TABLE};
    ALTER TABLE memories DROP COLUMN occurred;
  `);
  dropWriterGuard(db);
  createWriterGuard(db, WRITER_GUARD_V9);
}

/**
 * Version 7 back to 6, inside the caller's transaction: drops the RaBitQ index and puts the
 * version 6 guard back. The int8 vectors and a binary index are untouched.
 */
export function migrateV7toV6(db: Database): void {
  dropRabitqIndex(db);
  dropWriterGuard(db);
  createWriterGuard(db, WRITER_GUARD_V6);
}

/**
 * Version 2 to 3, inside the caller's transaction: adds the nullable `judgment` column. Every
 * existing row keeps its rid, FTS row and vector; nothing is rewritten.
 */
export function migrateV2toV3(db: Database): void {
  db.exec('ALTER TABLE memories ADD COLUMN judgment TEXT');
}

/**
 * Version 3 back to 2, inside the caller's transaction: drops the `judgment` column. Refuses
 * (throws) while any judgment is stored: version 2 has nowhere to keep it.
 */
export function migrateV3toV2(db: Database): void {
  const n = judgmentCount(db);
  if (n > 0) {
    throw new Error(
      `sqlite store: ${n} ${n === 1 ? 'memory is a judgment' : 'memories are judgments'}; schema version 2 cannot hold them`,
    );
  }
  db.exec('ALTER TABLE memories DROP COLUMN judgment');
}

/** How many judgment memories the store holds (schema version 3). */
export function judgmentCount(db: Database): number {
  return (
    db
      .prepare<[], { n: number }>(
        `SELECT COUNT(*) AS n FROM memories WHERE type = 'judgment' OR judgment IS NOT NULL`,
      )
      .get()?.n ?? 0
  );
}

/**
 * Version 2 back to 1, inside the caller's transaction: the reverse of
 * `migrateV1toV2`. Refuses (throws, so the caller's transaction rolls back) a
 * store holding anything version 1 cannot represent: a memory at another
 * level, an author with an account, or provenance.
 */
/**
 * How many memories version 1 cannot represent (another level, an account, provenance, or a
 * judgment).
 */
export function migrationBlockers(db: Database): number {
  const judgments = hasColumn(db, 'memories', 'judgment') ? ' OR judgment IS NOT NULL' : '';
  return (
    db
      .prepare<[], { n: number }>(
        `SELECT COUNT(*) AS n FROM memories
         WHERE level != 'user' OR author_account_ref IS NOT NULL OR provenance IS NOT NULL
           OR type = 'judgment'${judgments}`,
      )
      .get()?.n ?? 0
  );
}

const hasColumn = (db: Database, table: string, column: string): boolean =>
  db
    .prepare<[], { name: string }>(`SELECT name FROM pragma_table_info('${table}')`)
    .all()
    .some((c) => c.name === column);

export function migrateV2toV1(db: Database, dimension: number): void {
  const blocked = migrationBlockers(db);
  if (blocked > 0) {
    throw new Error(
      `sqlite store: ${blocked} memories are not plain Planet memories; schema version 1 cannot hold them`,
    );
  }
  // The version 1 table is built from named columns: a version 3 store's `judgment` (all NULL,
  // checked above) is simply left behind.
  db.exec(memoriesV1('memories_v1'));
  db.exec(`INSERT INTO memories_v1 (rid, id, org_id, customer_id, agent_id, project_id, scope_extra,
             ${BODY})
           SELECT rid, id, org_id, customer_id, author_agent_id, project_id, scope_extra, ${BODY}
           FROM memories ORDER BY rid`);
  const vec = vecRows(db, 'author_agent_id');
  db.exec('DROP TABLE memories');
  db.exec('ALTER TABLE memories_v1 RENAME TO memories');
  db.exec(INDEXES_V1);
  db.exec('DROP TABLE memories_vec');
  db.exec(vecV1(dimension));
  const insert = db.prepare<[string, Buffer, string, string, string]>(
    `INSERT INTO memories_vec (id, embedding, scope_key, project_key, tier)
     VALUES (?, vec_int8(?), ?, ?, ?)`,
  );
  for (const r of vec) {
    insert.run(
      r.id,
      r.embedding,
      scopeKeyV1(r.org_id, r.customer_id, r.author),
      r.project_key,
      r.tier,
    );
  }
}

/**
 * Raised by an open that may not migrate (`migrate: false`) when the store is
 * at an older schema version. Nothing was changed; any open that may migrate
 * (any `oort` command but the hooks) brings it up to date.
 */
export class StoreMigrationRequiredError extends Error {
  constructor(
    readonly path: string,
    readonly from: number,
  ) {
    super(
      from === SCHEMA_VERSION
        ? `sqlite store: ${path} needs its search index rebuilt; open it once without migrate: false (oort doctor does)`
        : `sqlite store: ${path} is at schema version ${from} and must be migrated to ${SCHEMA_VERSION}; open it once without migrate: false (oort doctor does)`,
    );
    this.name = 'StoreMigrationRequiredError';
  }
}

/**
 * Raised by every open of a store a newer Oort upgraded (its schema version is above this one's):
 * this Oort cannot read it, and nothing was changed. The memories are safe; an Oort at least as
 * new as the one that upgraded it opens the store.
 */
export class StoreNewerError extends Error {
  constructor(
    readonly path: string,
    /** The store's schema version. */
    readonly found: number,
    /** The newest schema version this Oort reads. */
    readonly supported: number = SCHEMA_VERSION,
  ) {
    super(
      `sqlite store: schema version ${found} is not supported (expected ${supported}): a newer Oort upgraded ${path}. The memories are safe; run \`oort update\` so this Oort can read them`,
    );
    this.name = 'StoreNewerError';
  }
}

/** The schema version recorded in `db`, or undefined for a new (empty) database. */
export function schemaVersionOf(db: Database): number | undefined {
  if (!exists(db, 'meta')) return undefined;
  const v = db
    .prepare<[], { value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")
    .get()?.value;
  return v === undefined ? undefined : Number(v);
}

/**
 * Throws, naming how many, when a version 1 store holds memories with an
 * empty org, customer or agent id. Grants never allowed one, but the 0.1.0
 * store did not check, and there is no owner or author such a row could be
 * given without guessing, so the migration refuses rather than move it.
 */
export function assertMigratable(db: Database): void {
  const bad = db
    .prepare<[], { n: number }>(
      `SELECT COUNT(*) AS n FROM memories
       WHERE coalesce(org_id, '') = '' OR coalesce(customer_id, '') = '' OR coalesce(agent_id, '') = ''`,
    )
    .get();
  const n = bad?.n ?? 0;
  if (n > 0) {
    throw new Error(
      `sqlite store: ${n} ${n === 1 ? 'memory has' : 'memories have'} an empty org, customer or agent id, which schema version ${SCHEMA_VERSION} cannot hold; nothing was changed. Export them with Oort 0.2.x (oort export), delete them (DELETE FROM memories WHERE org_id = '' OR customer_id = '' OR agent_id = ''), then open the store again`,
    );
  }
}

export interface ApplySchemaOptions {
  /**
   * false: refuse (`StoreMigrationRequiredError`) instead of migrating an
   * older store. Default true. The caller backs the store up before an open
   * that migrates; `applySchema` never copies anything.
   */
  migrate?: boolean;
  /** One-line notices (the rebuild, an unknown ICU). Default: none. */
  log?: (message: string) => void;
  /** The runtime's ICU version, for the drift guard (default `lexicalIcuVersion()`). */
  icu?: string;
  /** Which dense index the store should have (default `auto`); see `binaryIndexPlan`. */
  vectorIndex?: VectorIndex;
  /** `vectorIndex: 'auto'` builds the binary index at this many vectors (default 100,000). */
  binaryAutoThreshold?: number;
}

/**
 * Creates every table and index of a new store at the current version, and
 * migrates a version 1, 2 or 3 store to it (unless `migrate` is false). A version 4 store whose
 * lexical index is stale (`lexicalIndexState`) has it rebuilt, unless `migrate` is false.
 * Records `dimension` on first open and refuses a store whose recorded
 * dimension differs, or whose schema version is newer (`StoreNewerError`) or unknown. Runs in one
 * IMMEDIATE transaction so concurrent first opens (hook processes) serialise:
 * exactly one of them migrates, the others find the current version.
 */
export function applySchema(db: Database, dimension: number, opts: ApplySchemaOptions = {}): void {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cursors (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cold_index (id TEXT PRIMARY KEY, path TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ${PREDICTION_TABLE} (
        id TEXT PRIMARY KEY,
        level TEXT NOT NULL,
        org_id TEXT NOT NULL,
        customer_id TEXT,
        agent_id TEXT,
        hive_id TEXT,
        run_id TEXT,
        project_id TEXT,
        author_agent_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        resolved INTEGER NOT NULL,
        record TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ${PREDICTION_TABLE}_created ON ${PREDICTION_TABLE} (created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS ${PREDICTION_TABLE}_expires ON ${PREDICTION_TABLE} (resolved, expires_at);
      CREATE INDEX IF NOT EXISTS ${PREDICTION_TABLE}_address ON ${PREDICTION_TABLE} (org_id, level, customer_id, agent_id, resolved);
      CREATE INDEX IF NOT EXISTS ${PREDICTION_TABLE}_pending ON ${PREDICTION_TABLE} (org_id, level, customer_id, agent_id, author_agent_id) WHERE resolved = 0;
      CREATE TABLE IF NOT EXISTS ${FEEDBACK_TABLE} (
        id TEXT PRIMARY KEY,
        level TEXT NOT NULL,
        org_id TEXT NOT NULL,
        customer_id TEXT,
        agent_id TEXT,
        hive_id TEXT,
        run_id TEXT,
        project_id TEXT,
        author_agent_id TEXT NOT NULL,
        memory_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        helped_key TEXT,
        record TEXT NOT NULL
      );
    `);
    // A table an earlier build of this feature made has no helped_key, and its indexes had other
    // shapes: add the column and replace them (the table was never in a release).
    const cols = db
      .prepare<[], { name: string }>(`SELECT name FROM pragma_table_info('${FEEDBACK_TABLE}')`)
      .all()
      .map((c) => c.name);
    if (!cols.includes('helped_key')) {
      db.exec(`ALTER TABLE ${FEEDBACK_TABLE} ADD COLUMN helped_key TEXT`);
    }
    db.exec(`
      DROP INDEX IF EXISTS ${FEEDBACK_TABLE}_address;
      DROP INDEX IF EXISTS ${FEEDBACK_TABLE}_memory;
      CREATE INDEX IF NOT EXISTS ${FEEDBACK_TABLE}_node ON ${FEEDBACK_TABLE} (org_id, level, customer_id, agent_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS ${FEEDBACK_TABLE}_memory_status ON ${FEEDBACK_TABLE} (memory_id, status);
      CREATE INDEX IF NOT EXISTS ${FEEDBACK_TABLE}_status ON ${FEEDBACK_TABLE} (status, created_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS ${FEEDBACK_TABLE}_helped ON ${FEEDBACK_TABLE} (helped_key) WHERE helped_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS ${FEEDBACK_TABLE}_pending ON ${FEEDBACK_TABLE} (org_id, level, customer_id, agent_id, author_agent_id) WHERE status = 'pending';
    `);
    const get = db.prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?');
    const put = db.prepare(
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    );

    const stored = get.get('dimension')?.value;
    if (stored !== undefined && stored !== String(dimension)) {
      throw new Error(
        `sqlite store: the store was created with dimension ${stored}, opened with dimension ${dimension}`,
      );
    }

    const version = get.get('schema_version')?.value;
    // Said only by the process that rebuilds, inside its transaction: another open that waited
    // for the lock finds the work done and says nothing.
    const rebuilding = (): void => {
      const n = db.prepare<[], { n: number }>('SELECT count(*) AS n FROM memories').get()?.n ?? 0;
      opts.log?.(`Rebuilding the search index (${n} ${n === 1 ? 'memory' : 'memories'})…`);
    };
    const fresh = version === undefined && !exists(db, 'memories');
    if (fresh) {
      db.exec(memoriesV2('memories', true, true));
      db.exec(INDEXES_V2);
      migrateV7toV8(db);
      createLexicalIndex(db);
      recordLexical(db, opts.icu ?? lexicalIcuVersion());
      migrateV8toV9(db);
      migrateV9toV10(db);
    } else if (version === '1') {
      if (opts.migrate === false) throw new StoreMigrationRequiredError(db.name, 1);
      assertMigratable(db);
      rebuilding();
      migrateV1toV2(db, dimension);
      migrateV2toV3(db);
      migrateV3toV4(db);
      migrateV4toV5(db);
      migrateV5toV6(db);
      migrateV6toV7(db);
      migrateV7toV8(db);
      migrateV8toV9(db);
      migrateV9toV10(db);
    } else if (version === '2') {
      if (opts.migrate === false) throw new StoreMigrationRequiredError(db.name, 2);
      rebuilding();
      migrateV2toV3(db);
      migrateV3toV4(db);
      migrateV4toV5(db);
      migrateV5toV6(db);
      migrateV6toV7(db);
      migrateV7toV8(db);
      migrateV8toV9(db);
      migrateV9toV10(db);
    } else if (version === '3') {
      if (opts.migrate === false) throw new StoreMigrationRequiredError(db.name, 3);
      rebuilding();
      migrateV3toV4(db);
      migrateV4toV5(db);
      migrateV5toV6(db);
      migrateV6toV7(db);
      migrateV7toV8(db);
      migrateV8toV9(db);
      migrateV9toV10(db);
    } else if (
      version === '4' ||
      version === '5' ||
      version === '6' ||
      version === '7' ||
      version === '8' ||
      version === '9' ||
      version === String(SCHEMA_VERSION)
    ) {
      // Version 4 to 5 adds columns and an empty index, 5 to 6 and 6 to 7 the writer guard, 7 to
      // 8 the link schema filled from stored rows: no rebuild, and no notice. 8 to 9 rebuilds the
      // lexical index (CON-159), and says so. 9 to 10 reads each memory's event time.
      const older = ['4', '5', '6', '7', '8', '9'];
      if (older.includes(version)) {
        if (opts.migrate === false) throw new StoreMigrationRequiredError(db.name, Number(version));
        if (version === '4') migrateV4toV5(db);
        if (version === '4' || version === '5') migrateV5toV6(db);
        if (version !== '7' && version !== '8' && version !== '9') migrateV6toV7(db);
        if (version !== '8' && version !== '9') migrateV7toV8(db);
        if (version !== '9') {
          if (!isLexicalIndexV9(db)) rebuilding();
          migrateV8toV9(db, opts.icu ?? lexicalIcuVersion());
        }
        migrateV9toV10(db);
      }
      // An index to repair is a migration: an open that may not migrate (a hook) refuses, changing
      // nothing, rather than create an empty index that would then look current. The same for a
      // store whose link indexes an earlier build of this version created (CON-149): the next
      // open that may migrate replaces them.
      if (opts.migrate === false && (indexNeedsRepair(db) || linkIndexesOutdated(db))) {
        throw new StoreMigrationRequiredError(db.name, SCHEMA_VERSION);
      }
      if (opts.migrate !== false) ensureLinkIndexes(db);
      // A pending-rebuild mark an earlier build of version 9 could leave; nothing reads it.
      if (opts.migrate !== false) db.exec("DELETE FROM meta WHERE key = 'lexical_rebuild'");
      // The drift guard needs a write; an open that may not migrate (a hook) leaves it to the next.
      if (opts.migrate !== false) {
        const icu = opts.icu ?? lexicalIcuVersion();
        const state = lexicalIndexState(db, icu);
        if (state === 'rebuild') {
          rebuilding();
          rebuildFts(db, 2, icu);
        } else if (state === 'record-icu') recordLexical(db, icu);
        else if (state === 'unknown-icu') {
          opts.log?.(
            `sqlite store: this runtime reports no usable ICU version (${JSON.stringify(icu)}); Thai, Lao, Khmer and Myanmar words are matched as the index was built`,
          );
        }
      }
    } else {
      const found = Number(version);
      if (Number.isInteger(found) && found > SCHEMA_VERSION) {
        throw new StoreNewerError(db.name, found);
      }
      throw new Error(
        `sqlite store: schema version ${version ?? 'unknown'} is not supported (expected ${SCHEMA_VERSION})`,
      );
    }
    put.run('schema_version', String(SCHEMA_VERSION));
    if (stored === undefined) put.run('dimension', String(dimension));

    // A new store got version 9's index above (`createLexicalIndex`); a migrated one has it
    // already, and one whose index needs repair was rebuilt above or refused.
    if (!exists(db, 'memories_vec')) db.exec(vecV2(dimension));
    if (!exists(db, PLACE_TABLE)) rebuildPlaceIndex(db, opts.log);
    createWriterGuard(db);
    // The vector indexes are writes: an open that may not migrate (a hook) uses what is there.
    // At most one of them is kept: the one `vectorIndex` asks for (`auto` keeps either).
    if (opts.migrate !== false) {
      const want = opts.vectorIndex ?? 'auto';
      const rq = rabitqIndexPlan(db, want);
      const plan = binaryIndexPlan(db, want, opts.binaryAutoThreshold);
      if (rq === 'drop') dropRabitqIndex(db);
      if (plan === 'build') buildBinaryIndex(db, dimension, opts.log);
      else if (plan === 'drop') dropBinaryIndex(db);
      if (rq === 'build') startRabitqBuild(db, dimension);
    }
  }).immediate();
}

/**
 * Takes a store's database back to schema version `to`: 1 for running Oort 0.2.x against it
 * again (the default), 2 for Oort 0.3 to 0.5, 3 for Oort before tokeniser v2, 4 for Oort before
 * spatial memory (0.8), 5 for Oort before the binary vector index, 6 for Oort before the RaBitQ
 * index (the RaBitQ index is dropped, a binary index kept), 7 for Oort before memory links (the
 * link schema is dropped), 8 for Oort before version 9's lexical index (it is rebuilt as version
 * 8's, with `contentless_delete` and no `FTS_VALUES_TABLE`), 9 for Oort before event time (the
 * `occurred` column and its index are dropped). Refuses, changing nothing, when the
 * store holds anything that version cannot represent (see `migrateV2toV1`, `migrateV3toV2`,
 * `migrateV5toV4` and `migrateV8toV7`). Leaving version 6 drops the binary index and the writer
 * guard; leaving version 4 rebuilds the lexical index with tokeniser v1. No other connection may
 * have the store open. Opening a store never does this: migrations only roll forward.
 */
export function downgradeSchema(
  db: Database,
  to: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 = 1,
  opts: { dropLinks?: boolean } = {},
): void {
  db.transaction(() => {
    const get = db.prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?');
    let version = Number(get.get('schema_version')?.value);
    if (version <= to && version >= 1) return;
    if (![2, 3, 4, 5, 6, 7, 8, 9, 10].includes(version)) {
      throw new Error(
        `sqlite store: cannot downgrade schema version ${Number.isNaN(version) ? 'unknown' : version}`,
      );
    }
    if (version === 10) {
      migrateV10toV9(db);
      version = 9;
    }
    if (version === 9 && to < 9) {
      // Below 4 the index is rebuilt with tokeniser v1 anyway: one rebuild, not two.
      migrateV9toV8(db, to >= 4);
      version = 8;
    }
    if (version === 8 && to < 8) {
      migrateV8toV7(db, opts.dropLinks === true);
      version = 7;
    }
    if (version === 7 && to < 7) {
      migrateV7toV6(db);
      version = 6;
    }
    if (version === 6 && to < 6) {
      migrateV6toV5(db);
      version = 5;
    }
    if (version === 5 && to < 5) {
      migrateV5toV4(db);
      version = 4;
    }
    if (version === 4 && to < 4) {
      rebuildFts(db, 1);
      version = 3;
    }
    // Version 1 is built from named columns (and refuses judgments), so going to 1 needs no
    // separate drop of `judgment` on the way.
    if (version === 3 && to === 2) migrateV3toV2(db);
    if (to === 1) {
      const dimension = Number(get.get('dimension')?.value);
      migrateV2toV1(db, dimension);
    }
    db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(String(to), 'schema_version');
  }).immediate();
}
