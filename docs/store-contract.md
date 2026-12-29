# The MemoryStore contract: grants

Every `MemoryStore` method takes a `Grant` first. The store enforces it itself; callers never
filter results afterwards. This is what keeps one user's, agent's or project's memories away from
another's when you embed `@oortmem/core`.

## Addresses and levels

Every memory has exactly one address. Its `level` says whose memory it is, and decides which fields
the address has:

| Level        | Space         | Address fields                                   |
| ------------ | ------------- | ------------------------------------------------ |
| `user`       | Planet        | `orgId`, `customerId`, `projectId?`              |
| `agent`      | Star          | `orgId`, `agentId`, `projectId?`                 |
| `agent-user` | Orbit         | `orgId`, `agentId`, `customerId`, `projectId?`   |
| `run`        | Flyby         | `orgId`, `agentId`, `runId`, `customerId?`, `projectId?` |
| `hive`       | Constellation | `orgId`, `hiveId`, `projectId?`                  |
| `hive`       | Galaxy        | `orgId`, `hiveId: 'root'`, `projectId?`          |

`orgId` is the owner: the storage, key and deletion boundary. Hive addresses never carry a
`customerId`. The node is the address without `projectId`; `projectId` binds a memory to a project
inside its node (absent means global).

Who wrote a memory is not part of its address: `author: { agentId, accountRef? }`. A person's agents
share their Planet; `author` keeps the explanation. An optional `provenance` records where a shared
copy came from.

A `Memory` written before levels has only `scope` (`orgId`, `customerId`, `agentId`,
`projectId?`). It lives in the Planet `(orgId, customerId, projectId)` and its author is `agentId`.
Stores return `address` only for levels other than Planet, `author` only when it differs from
`scope.agentId`, and `provenance` only when set, so such a memory comes back exactly as it was
written. Read them with `addressOf(m)` and `authorOf(m)`. To write at another level, spread
`addressed(address, author)` into the memory: it fills `scope` to match. A store rejects, writing
nothing, an illegal address (a missing or extra field for its level, an empty value, an unknown
level) or a `scope` that does not match the address and author, with a `RangeError`.

## Grants

A grant names a principal (`orgId`, `customerId`, `agentId`: who acts) and two sets of node
patterns, `readNodes` and `writeNodes`. A pattern names a node, a project set within it, and
optionally one author (`authorAgentId`); a memory is covered when some pattern matches its node
exactly (field by field, never by prefix), its project, and its author if the pattern names one.
Patterns may name nodes of other owners: whoever builds the grant has already decided the principal
may use them.

`localGrant` and `principalGrant` act for one agent of one person. They build two patterns per
side: the person's Planet, whichever of their agents wrote the memory, and the principal agent's
own Star (`{ level: 'agent', orgId, agentId }`). Another agent's Star is never covered, so one
agent never reads, changes or learns of another agent's private memory. Their two project sets
are:

- `read`: what `get`, `lexical`, `dense`, `list`, `coldGet` and `recordAccess` can see.
- `write`: what `upsert`, `upsertMany`, `forget`, `setTier`, `expireMany`, `coldPut` and
  `coldPutMany` can change.

`null` in a project set means global memories (no project).

Every grant also has a `home`: the node new memories are written to. For the local constructors it
is the Planet, or the agent's Star with `{ home: 'star' }`. With a Star home the write side is the
Star alone: the agent reads the shared Planet but cannot change any of it (upsert, forget, tiers,
expiry, cold copies; `observe` records an access on a Planet memory it re-observes but never
confirms it, and `recall` serves a cold Planet memory without hydrating it). The principal agent
id `ANONYMOUS_AGENT` (`anonymous`, a caller that named no agent) gets the Planet alone, read and
write, and can have no Star. `observe` addresses new memories there
(`homeAddress(grant, projectId)`), and never edits a memory in another node: an observation that
would supersede, correct or refine a memory outside its home becomes a new memory at home, and a
contradiction is recorded on it as a `level`/`contradicts` decision naming the other memory. That
id may be a Star memory other readers cannot see: anything that shows a memory's decisions to a
reader should drop a `level`/`contradicts` entry whose id the reader's grant cannot read (the CLI
and MCP server do). Recall still ranks by the full record.

Build grants with:

```ts
import { localGrant, principalGrant } from '@oortmem/core';

// Read and write the project and global memories of the person's Planet and this agent's Star
// (what the CLI and hooks use).
const g = localGrant({ orgId, customerId, agentId, projectIds: ['my-project', null] });

// The same, for an agent that keeps its new memories in its own Star.
const star = localGrant({ orgId, customerId, agentId, projectIds: [null] }, { home: 'star' });

// Read global memories but write only the project.
const narrow = localGrant(
  { orgId, customerId, agentId, projectIds: ['my-project', null] },
  { write: { orgId, customerId, agentId, projectIds: ['my-project'] } },
);

// Every project of one principal, for maintenance such as an export.
const all = principalGrant({ orgId, customerId, agentId });

// Node patterns: my Planet (every author) plus a Constellation of another owner, read-only.
const wide = nodeGrant({
  principal: { orgId, customerId, agentId },
  read: [
    { node: { level: 'user', orgId, customerId }, projectIds: 'all' },
    { node: { level: 'hive', orgId: 'org:acme', hiveId: 'checkout' }, projectIds: ['my-project'] },
  ],
  write: [{ node: { level: 'user', orgId, customerId }, projectIds: 'all' }],
});
```

`narrowGrant(g, nodes)` keeps only some of a grant's nodes (recall uses it to search one node at a
time), and `readableNodes(g)` lists them. The CLI, hooks and MCP server use `localGrant` and
`principalGrant`. `grant.read` and `grant.write` remain as the deprecated pre-level view of the
patterns (never wider than them).

### The Planet is shared by a person's agents

Before, the local constructors restricted the Planet pattern to memories the principal's own agent
wrote, so an agent id saw only its own writing. Now they read every author's Planet memories and add
the agent's Star. Nothing is rewritten in any store: the stored memories are the same, only what a
grant covers changed. Every local store so far was written as `claude-code`, so it reads exactly as
before. A library caller that used several agent ids to keep memories apart inside one Planet
should write those memories to each agent's Star (`addressed({ level: 'agent', orgId, agentId },
{ agentId })`), or build the old grant explicitly:

```ts
nodeGrant({
  principal: { orgId, customerId, agentId },
  read: [{ node: { level: 'user', orgId, customerId }, projectIds: 'all', authorAgentId: agentId }],
});
```

## Recall across levels

`recall` reads one node at a time and fuses the results (spec: recall per node, then fuse):

- **First stage per node.** Lexical and dense search run once per node the grant reads, and
  reciprocal rank fusion runs within each node as before. The nodes are then merged by fused score
  and reranked once. A recall over one node (or over a Planet and an empty Star) is exactly the
  recall of a single-node grant: same ids, order, scores and injected text.
- **`include`** names levels: `self` (the home node), `planet`, `star` (the calling agent's own),
  `constellation`, `galaxy`. It is intersected with the grant; a level the grant does not cover
  rejects with `ScopeDeniedError` (`code: 'scope_denied'`), never an empty result. Without it,
  every node the grant reads, with at most four hive nodes.
- **Specificity prior**, off by default (`recall.specificityPrior`, ε = 0): when set, each node's
  fused scores are scaled by `1 + ε × specificity / 3`, with an agent's Star (or Orbit, Flyby) 3,
  the Planet 2, a Constellation 1 and a Galaxy 0.
- **Conflict rule**, always on: when a returned memory records a contradiction of another returned
  memory in a different node, the narrower one ranks first and the wider one stays in the results,
  its `origin.overriddenBy` naming the narrower memory.
- **Origin.** Each recalled memory carries `origin`: its level, space, node label (`your Planet`,
  `Star cursor`, `Constellation checkout`), `from` (`from your Planet`, `from this agent's Star`),
  whether it is in the home node, and its author. `result.read` lists the nodes the recall read.
- **Labels.** `formatForInjection` names the node in each line (`- [semantic, Star cursor, 5h ago]`)
  only when some memory comes from outside the reader's home node, so a one-node recall reads as it
  always did. Labels are built from these fields only; brackets in memory text are escaped (`\[`,
  `\]`), so a memory cannot pass its text off as a label, and any `<oort-` or `</oort-` in it is
  written `&lt;oort-`, so it cannot close the block. Hive memories take at most 40% of the
  injection budget.

`consolidate` re-tiers each node of its grant on its own, so the Planet's tiers do not depend on
which agent ran it. Inside a node it ranks each project, and the global memories, on its own
(`hotTopN` each), so a global memory's tier does not depend on which project ran it.

A grant is frozen and nominal. A plain object with the same fields is not a grant: TypeScript
rejects it, and every store rejects it at run time with a `TypeError`.

## What a store guarantees

- **Out of grant looks like missing.** An id outside the grant gives `null`, `false`, a skipped
  entry or a silent no-op, exactly as an unknown id does. Nothing in a result or error tells the
  two apart.
- **Writes stay inside `write`.** `upsert` and `upsertMany` reject with `GrantError`, and write
  nothing, when a memory's address and author are outside `grant.write`, or when a record with
  that id already exists at another address. Both cases use the same message. A batch is all or
  nothing.
- **Addresses never change.** An existing id keeps its address, author and scope; changing any of
  them is a `GrantError`.
- **Cursors belong to the principal.** All projects of one principal share them; other principals
  never see them.
- **A zero vector matches nothing** (CON-141). An all-zero vector has no direction,
  so cosine similarity is undefined for it. `upsert` keeps no all-zero `embedding` (the memory is
  stored without one, and only lexical search finds it), and `dense` with an all-zero query
  resolves to `[]`, so recall answers from lexical search alone. The SQLite store applies the
  query check in `dense` itself, before it chooses an index, so every index it has goes through
  it; a zero vector an older version stored is never returned either.
- **`forget` leaves no copy in the SQLite file** (CON-140). The store runs with
  `PRAGMA secure_delete`, so a deleted or rewritten row is overwritten with zeros instead of
  staying in a free page. The lexical index (schema version 9, CON-159) is a plain contentless
  FTS5 table with FTS5's `secure-delete` option on, and `memories_indexed` keeps the exact strings
  each memory was indexed with. `forget`, and every rewrite, hands those strings to FTS5's
  `'delete'` command, which removes the row's terms from the index's pages in place, and deletes
  the side row in the same transaction. One thing stays: FTS5 keeps a key for each page of the
  index, a prefix of the page's first term, and deleting that term leaves the key. So before the
  transaction commits, the store looks for a key that is a prefix of a deleted term, as FTS5's
  tokenizer stored it, and of no live term; only when it finds one does it merge the index
  (`optimize`), which writes every key again.
  `forget` no longer rewrites the whole search index otherwise, so it stays quick as the store
  grows. `forget` then truncates the WAL (`journal_size_limit = 0`) and logs a notice when
  another connection's read keeps it from doing so. Text an edit replaced leaves the index the
  same way.
- **A store from 0.9.0 or older is rewritten once** (CON-140). It ran without `secure_delete`, so
  its free pages can still hold text deleted then. The first open that may migrate, on a file of
  at most `ERASE_AUTO_MAX_BYTES` (32 MiB), deletes stored zero vectors, merges the lexical index,
  runs `VACUUM`, truncates the WAL and records `old_text_erased` in `meta`, but only once the
  checkpoint finished (a reader mid-read leaves it pending, for the next open); a bigger store waits
  for `vacuumSqliteStore` (`oort doctor --vacuum`, which also removes zero vectors stored after
  it), and `sqliteEraseState` says which. An open
  with `migrate: false` never runs it. A store this version creates is recorded at once.
- Copies of the file the store made before a migration (`oort.sqlite.pre-v*`), the cold blob files
  the filesystem has freed, and any backup you took are out of its reach: `oort doctor` lists the
  migration copies.
- **`upsertManyIfUnchanged`** (optional, CON-144): `upsert` for each write whose record still
  has the `updatedAt` and `tier` of the snapshot it was computed from, in one transaction; the
  others (changed, gone, or outside the grant) are skipped and listed. `forgetMemory` uses it so a
  rewrite never overwrites a change made while the writer answered, and `observe` for a turn saved
  late.
- **`upsertAllIfUnchanged`** (optional, CON-231): `upsertMany` for a list that can hold new
  memories, only while every record it was computed from still has the `updatedAt` and `tier` it was
  read with. Returns `true` when the list was written, and `false` with nothing written when one
  record changed, is gone or is outside the grant. The check and the writes are one transaction: a
  check in an earlier one lets a forget by another process land in between, and the write then
  brings the memory back. The conformance suite cannot prove this: it checks that all or nothing is
  written, but nothing it does lands between the check and the write, so a store that checks first
  and writes in a second transaction passes it. Test that with a second connection.
  The guard sees only a write that changes `updatedAt` or `tier`. An access record and an expiry
  (`expireMany`) change neither, so the list overwrites them, and a write that changes what a memory
  says must give it a new `updatedAt`.
  `observe` uses the method for a change to a stored memory, and `recall` to restore a cold one. A
  late turn, which only adds a decision to a memory, goes through `upsertManyIfUnchanged`.
  Without it a change to one memory goes through `upsertManyIfUnchanged`, and a change to several is
  compared just before `upsertMany`, which leaves that short gap.

## Links

A store that sets `links: true` (CON-148) keeps relationships between memories and implements
three more methods. A link holds no content: two ids, a kind, who asserted it and when.

- `link(grant, a, b, { assertedBy, at? })` writes an `explicit` link, once per pair, and removes a
  block on the pair. `assertedBy` is `user` or `agent`; linking again as `user` upgrades an
  `agent` link, and an agent never downgrades a person's. Returns
  `{ linked, unblocked, assertedBy }`.
- `unlink(grant, a, b, { assertedBy, at? })` deletes the pair's `explicit` and `recalledWith`
  rows. When none was deleted, or the pair is related by an index (a shared entity key, or the
  same session in the same node), it writes a `blocked` row. Returns `{ removed, blocked }`.
  Called as `agent` on a link asserted by `user`, it changes nothing and returns
  `{ removed: false, blocked: false, refused: 'asserted-by-user' }`. `link` as `agent` on a pair
  blocked by `user` likewise changes nothing and returns `refused: 'asserted-by-user'`.
- `upsertManyLinked(grant, memories, pairs, { assertedBy })` is `upsertMany` followed by `link`
  for each pair, in one transaction (an import). A pair `link` would refuse is skipped.
- `linksOf(grant, id)` returns `{ links, blocked, hidden }` for a memory inside `grant.read`:
  `links` and `blocked` hold only rows whose other end is inside `grant.read`; `hidden` counts
  the stored link rows (not blocks) whose other end is not. `null` for a memory outside it.

The rules every such store keeps:

- **Both ends writable, one node, never `hive`.** `link` and `unlink` need both memories inside
  `grant.write`, at the same node (project excluded), not at level `hive`, and distinct. For
  anything else they return `null` and write nothing, exactly as for an id that does not exist.
- **`user` is a record, not a right.** `assertedBy: 'user'` means the caller says the link was
  confirmed at a terminal. A store never gives a `user` link more access than an `agent` link.
- **Forget cascades.** `forget` removes every link, block and entity row of the memory in the
  same transaction as the memory. Nothing of a forgotten memory is left in the link tables.
- **Upsert keeps links.** A rewrite of a memory (including the successor rewrite `forgetMemory`
  does) keeps its links and rewrites its entity rows.
- **The entity index holds current memories only.** A memory has one row per normalised entity
  (`entityKeys`: NFKC, lower case, whitespace collapsed, 2 to 128 characters, at most 16 per
  memory) while it is not expired, not superseded and not at level `hive`. `expireMany` and a
  superseding upsert remove its rows.
- **Episode positions.** A memory with `source.sessionId` (not at level `hive`) has a position in
  its node's session: facts of one `turnRef` share a position, and a rewrite keeps it.

Recall reads links through one more method (CON-149):

- `neighbours(grant, seedIds, opts)` returns `{ neighbours, skipped? }`: the memories one link
  away from the seeds, as `{ id, kind, from, weight }` (and, for `explicit`, `assertedBy`) and
  nothing else. `opts.kinds` picks from
  `explicit`, `episode` and `about`; `explicitBy: 'user'` keeps only explicit links asserted by
  `user`; `currentOnly` drops expired and superseded memories; `spatial` drops memories outside
  the place filter; `fMax` (50) and `budgetMs` bound the read.

Its rules:

- **Only what the reader may reach.** A neighbour is listed only when `grant.read` covers both it
  and its seed, the two are at the same node, that node is not at level `hive`, and the pair is not
  blocked. A seed outside the grant contributes nothing, exactly as an unknown id.
- **Every bound is counted after the grant.** At most 16 explicit links and 6 episode neighbours
  per seed, and 20 per entity, newest first, of the rows the grant reads. An entity that `fMax` or
  more readable memories carry relates nothing; a rarer one weighs `1 − ln(fan) / ln(fMax)`, where
  `fan` counts readable memories only. Below the work bound that follows, rows outside the grant
  never change which neighbours a reader gets, or their weights.
- **Weights.** `explicit` is 1. `episode` reaches 3 turns: 1 for a fact of the same turn,
  `exp(−d / 3)` for a later turn and half that for an earlier one. Several shared entities
  combine as `1 − Π(1 − w)`.
- **A work bound that does not depend on the grant.** Before a read, the store counts the index
  rows it would touch, up to a bound: `rawScanLimit(fMax)` (64 × `fMax`) rows of one entity in one
  node, 512 explicit links of one seed asserted by `user` and 512 asserted by `agent` (counted
  apart, so links an agent writes never use up a person's; the caps of 16 are apart too, a
  person's first), 512 memories in the turns around one seed. Every count stays inside the
  seed's own node. Past the bound
  that read is not made: the entity (or that seed's links) contributes nothing to this call, and
  the result has `skipped: true`. Nothing is returned from a cut-off read. This is the one way
  rows outside a grant can show: a reader who already holds an entity can learn that its node has
  more rows of it than the bound. Any work bound that does not depend on the grant reveals its own
  threshold; it is set far above the hub cutoff so that it is rarely reached.
- **Each read is one index range.** A store answers every one of these reads, and every count,
  from an index that leads with the seed's node or the seed itself, so rows other nodes hold (a
  session id is whatever its writer says) are never visited. The SQLite store's tests ask SQLite
  for each statement's plan and fail on a scan.
- **Nothing to follow, nothing read.** Asked only for explicit links asserted by `user`
  (recall's default), a store that holds none answers from a cached check and reads nothing.
- **The budget.** The clock is read between reads, not inside one: before each kind and before each entity's read. Once
  `budgetMs` has passed, the store returns what it has with `skipped: true`.

A store without `neighbours` gets no hop. Recall reads every neighbour again under the same
grant before using it, so a store's mistake cannot bring in a memory the reader does not read.

## Places (spatial memory)

A store that sets `spatial: true` (0.9.0 or newer, CON-84) keeps `Memory.place` as written and
takes a fourth argument on `lexical` and `dense`: `SearchOptions { spatial?: SpatialFilter }`.
It applies the filter inside the search, before `k` is taken, exactly as it applies the grant, so a
spatial recall never comes back short because other places filled the top `k`:

- `within: 'room:B'` keeps memories whose `place.nodeId` contains those whole `/`-separated
  segments, contiguously, at any depth (`room:B2` and a memory without a path never match);
- `near: { mapId, frame?, pose, radius }` keeps memories whose `place` has a `pose` on the same
  map and frame (`frame` defaults to `map`) within `radius` metres of `pose`, measured to the
  memory's `extent` (0 inside it); `z` counts only when both sides have one;
- both together must both hold.

Recall checks the filter before any read, passes `SearchOptions` only when there is a filter, and
refuses one (`SpatialUnsupportedError`) on a store without `spatial: true`, which would otherwise
return every place. `spatialConformance(name, make)` in `@oortmem/core/store-conformance` proves a
store: the place round-trips, whole-segment matching, the radius and its edge, other maps and frames,
the combined filter, the grant still applying, and the filter applying before `k`.

Oort Cloud (0.11.0 or newer) holds places too and applies the same rules behind its API: a place or a
filter is checked with core's rules (`400 bad_place`, nothing saved), and the filter applies before
ranking and before `k`. A spatial recall there reads only the account's own memories, never a
Constellation (a Constellation copy carries no place). A `near` whose region holds more than 2,000
placed memories the caller can read (after `within`) is refused with `400 bad_place`, asking for a
smaller radius or a `within`. The routes and limits are in `packages/cli/test/cloud-contract.json`
(`places`).

## Event time

A memory may carry `occurred`: when what it tells of happened, read in code from its text when it
is written, against the time of the turn that said it. Each entry is `{ from, to, precision,
source }`: ISO instants in UTC, `from` before `to` and at most 367 days apart, `precision` one of
`day`, `week`, `month`, `year` or `span`, and `source` one of `explicit` (a stated date),
`relative` ("last weekend", "two weeks ago") or `mention` (the day it was said, always last). At
most nine entries. Core's `checkOccurrences` checks a value as a store must on write, and a store
refuses a write whose `occurred` fails it. The write path never sends one that would: what Oort
reads from text keeps only times a store accepts (a year from 0 to 9999, so "5012 BC" adds
nothing), and `observe` and `oort import` store a memory without event time rather than fail when
the reading does not hold. An `occurred` a caller sets itself is checked strictly. When
`forgetMemory` rewrites a later memory that restated a forgotten one, it reads the new text's dates
again (`rewrittenOccurred`, against the turn the memory was written in, recovered from its
recorded `said-at` and its `mention`) and sends the new `occurred`, and the validity bounds the new
text sets in place of those the old text set (`rewrittenValidity`), in the same guarded write as
the text, so a store that replaces a memory's occurrences on every write keeps no date that only
the forgotten text stated. The memories next to it that took such a date (a correction's copied
start or end, the end of the memory before) are then written with a new one, one guarded write
each.

A store that sets `occurrences: true` keeps `occurred` as written and has
`occurredIn(grant, { from, to }, k, opts?)`: the memories in the grant with an occurrence that
overlaps `[from, to)`, as `Hit`s, at most `k`. Those with a stated time come before those placed
only by when they were said, then the one whose occurrence's middle is nearest the range's middle,
then by id. The score only orders. A cold memory counts. A spatial filter in `opts` applies as it
does to `lexical` and `dense`. Recall calls it beside the lexical search when a question names a
past time, and fuses what it returns as one more ranked list (see Time in `docs/cli.md`).

A store without it still works: recall ranks the memories the lexical and dense searches found by
the `occurred` they come back with, or, without one, by their `validFrom` as the day they were said.
`occurrenceConformance(name, make)` in `@oortmem/core/store-conformance` proves a store: the
round trip and rewrite, the check on write, overlap with its bounds, a long occurrence found from
its far end, the order and `k`, the grant and a spatial filter, forget and cold memories, and the
event dates of a memory a forget rewrites.

## Judging predictions

A store that sets `predictions: true` keeps the predictions `judge` makes, so a person can
resolve them later. A prediction is a record of its own, never a memory: recall, export, sync
and the memory methods never see it. It carries an address like a memory (`scope`, optional
`address` and `author`), and the store applies the grant to it the same way:

- `putPrediction(grant, p, expect?, caps?)` writes `p` inside `grant.write` (else `GrantError`). With
  `expect: { revision: null }` it writes only a new id; with `expect: { revision: n }` it
  replaces only a record whose `revision` is `n`. It returns `false`, writing nothing, when the
  guard fails, or when the id exists at another address or outside the grant. Two resolves of
  one prediction therefore never both land.
- `getPrediction(grant, id)` returns the record when it is inside `grant.read`, else `null`.
- `listPredictions(grant, opts?)` returns readable records newest first (`createdAt`, then
  `id`). `status` is `pending` or `resolved`; `citing` keeps records whose `precedentIds` or
  `resolution.judgmentId` holds that judgment id; `idPrefix` keeps ids that start with it (taken
  literally, so `%` and `_` match only themselves); `domain` keeps one domain; `unexpiredAt`
  drops pending records whose `expiresAt` is at or before it. `limit` applies after the grant
  and every filter, so it never comes back short because of rows the grant cannot read.
  `selectPredictions` in `@oortmem/core` is the shared filter and order.
- `forgetPrediction(grant, id, expect?)` deletes the record when it is inside `grant.write`, and
  returns whether it did. With `expect: { revision: n }` it deletes only a record whose
  `revision` is still `n`, so an agent never deletes a prediction a person resolved meanwhile.
- `purgePredictionsCiting(grant, judgmentId, by, at)` replaces every record that cites the judgment
  with `purgedPrediction(p, by, at)`, at every address, not only the grant's: the caller is
  withdrawing, purging or forgetting that judgment, and derived copies go with it, as a memory's
  links do on forget. So it rejects with `GrantError`, changing nothing, when the store holds the
  judgment and it is outside `grant.write` (newer than 0.12.0). For a judgment that is gone it
  purges what still cites it. It returns `{ purged, leftover }`; core fails the withdraw, purge or
  forget when `leftover` is not empty. Core calls it before it changes the judgment and once more
  after, for a prediction that judging kept in between, and again when a failed call is repeated. It
  makes the change through `upsertManyIfUnchanged`, so a forget or purge that lands in between is
  not undone (newer than 0.12.0). A forget withdraws the judgment before it deletes the row, so
  there is always a record to repeat it on.
- `pruneExpiredPredictions(now, limit)` deletes up to `limit` unresolved records whose
  `expiresAt` is at or before `now`, at every address. Resolved records are never pruned.
  It is not limited to a grant because an expired pending prediction can no longer be resolved by anyone.
- `countPendingPredictions(p)` counts the unresolved records `p`'s author keeps at `p`'s node,
  across every project. Judging passes caps to `putPrediction` as its `checks` (5,000 per author
  and 50,000 for all authors at the node): the store counts both in the write's transaction and
  resolves to `'pending-cap'`, writing nothing, when a new unresolved prediction would pass either.
  Without caps, `putPrediction` resolves to a boolean as before.
- `checks.citedStand` (newer than 0.12.0): a new prediction is not written, and `putPrediction`
  resolves to `false`, when the store holds no judgment by one of its `precedentIds`, or holds it
  withdrawn. A judgment can be withdrawn while judging waits for its model. Without this check, in
  the write's transaction, the prediction would keep text that the purge has already passed.

A forgotten or purged record leaves none of its text in a log or journal the store keeps: the
SQLite store truncates its write-ahead log after each one, as it does after a memory's forget.

Every operation takes and returns plain JSON. Expiry (30 days for a pending prediction) and the
rules of resolve live in `@oortmem/core`, not in the store. A store that also erases an end
user's data deletes their predictions too. The SQLite store keeps them in a `predictions` table
with the same address columns as `memories` (so the grant predicate runs in SQL), `created_at`,
an indexed `expires_at`, `resolved` and the record as JSON. It creates the table when it opens,
with no schema version change: an older Oort ignores the table, a downgrade leaves it, and a
backup copies it. `predictionsConformance(name, make)` in `@oortmem/core/store-conformance`
proves a store.

## Known limit

SQLite's lexical scores come from FTS5's `bm25`, which uses term statistics over the whole table.
Another tenant's text in the same database file can shift a tenant's lexical scores and, near the
cut-off, their order. Results never include another tenant's memories. Keep tenants in separate
database files when score independence matters.

## SQLite schema versions

`@oortmem/store-sqlite` schema version 2 stores the address (`level`, `org_id`, `customer_id`,
`agent_id`, `hive_id`, `run_id`, `project_id`), the author (`author_agent_id`,
`author_account_ref`) and `provenance` per memory, with a `CHECK` that each level fills exactly its
own fields. Vectors are partitioned by node, with project and author as filter columns.

Schema version 3 (judgment memory, CON-71) adds one nullable column, `judgment`: the JSON
`judgment` record of a `judgment` memory, NULL on every other row. Opening a version 2 store adds
the column in one transaction (`ALTER TABLE … ADD COLUMN`); nothing else is rewritten. It takes the
same copy first as the version 1 migration below, to `<path>.pre-v3.<UTC time>`
(`listBackups(path, 'pre-v3')`), and the hooks leave it to the next `oort` command the same way.
A version 1 store goes to version 2 and then 3 in one transaction, with one `pre-v2` copy.

Schema version 4 (tokeniser v2, CON-110) rebuilds the lexical index. Core's `tokenizeLexical` became
script-aware: CJK text is indexed as overlapping character bigrams, Thai, Lao, Khmer and Myanmar as
words (`Intl.Segmenter`), combining marks stay inside words, and Latin diacritics are folded. Its
output for plain English is byte-identical to version 1's, emoji included (variation selectors,
keycaps and ZWJ sequences separate words, as before, and so do `…` and `‥`). NFKC folds
compatibility forms on purpose: full-width ASCII (`ＡＰＩ` is `api`), fractions (`½` is `1 2`), super-
and subscripts (`x²` is `x2`) and ligatures (`ﬁ` is `fi`); `™` and `℠` separate words, as before. The index is declared with
`unicode61 remove_diacritics 0 categories 'L* N* Co M*' tokenchars '-_.'` (`FTS_TOKENIZE`), so FTS5
keeps the marks too. Opening a version 3 store drops `memories_fts` and creates the index as
`memories_fts2` with the new declaration (renamed so that an older Oort still running against the
store, an MCP server or daemon started before the upgrade, fails on its next write instead of
indexing tokens nothing would find) and indexes every memory again from its stored text (a cold
memory from its stub and entities only), in one transaction, after a copy to `<path>.pre-v4.<UTC
time>`. No vector, cold blob or row changes, and no vendor is called. The new index is optimised
into one segment. Its BM25 row and token totals count the live rows only, where the old index also
counted every row ever rewritten (a contentless-delete index never subtracts one), so lexical scores
shift once, and so can the order of results: a one-time ranking change from correcting the index's
statistics. Which memories match does not change. `meta` records
`lexical_version` (2) and ICU's major version. A migrating open rebuilds the index again when the
tokeniser version differs, or when ICU's major version is newer than the one recorded and the store
holds Thai, Lao, Khmer or Myanmar text (their word breaks come from ICU's dictionaries; nothing else
changes with ICU). An index recorded by a newer ICU is left alone, so two Node versions on one
machine do not rebuild in turn, and an ICU version that is empty or not a number never triggers a
rebuild (with segmented text in the store, the open logs a warning). A version 4 index that is not
right for its memories (under the old name, missing, or empty beside stored memories) is rebuilt
the same way; an open with `migrate: false` refuses it with `StoreMigrationRequiredError`, changing
nothing. Versions 1 and 2 go up to 4 in the same single transaction. An open that rebuilds prints one line first, "Rebuilding the search
index (N memories)…", and waits up to 60 seconds (`MIGRATION_BUSY_TIMEOUT_MS`) for another
connection's write lock, whatever `busyTimeoutMs` is.

Schema version 5 (spatial memory, CON-84) adds two nullable columns, `place` (the JSON place) and
`place_node` (its path, for `within`), and an R*Tree, `memories_place`, holding the bounding box of
each placed memory's region with its map and frame as an auxiliary column. `near` is a box query on
the R*Tree, then an exact distance check (`oort_place_distance`, a deterministic SQL function the
store registers). A version 4 store gains the columns and the empty R*Tree in one transaction,
after a `pre-v5` copy (`listBackups(path, 'pre-v5')`); nothing is rewritten and the lexical index
is not rebuilt. Older versions go up through 4 to 5 in the same transaction, and on to 6.

Schema version 6 (the binary vector index, CON-17; Oort 0.9.0 or newer) adds a second, optional
dense index beside the int8 vectors, and a guard that stops an older Oort from writing.

- **The binary index.** `memories_vec_bit` is a sqlite-vec `vec0` table holding, for every hot and
  warm memory with a vector, a 1-bit code of the vector (`bit[W]`, W the dimension rounded up to a
  power of two: 512 for 512, 512 for 384, 1024 for 1024), partitioned by node with project and
  author as filter columns like `memories_vec`, and the memory's int8 vector again as an auxiliary
  column for rescoring. The code is the sign of each value after a fixed randomized Hadamard
  rotation (the rotation RaBitQ uses), so Hamming distance estimates the angle between vectors. A
  dense query takes the `10 × k` nearest codes by Hamming distance (at most 4096) and rescores them
  with the exact int8 cosine. `dense` returns the same scores either way (the int8 cosine); with the
  binary index, a memory the codes rank outside the `10 × k` candidates can be missed. A spatial
  filter (`near`, `within`) applies inside the binary KNN as inside the int8 one, so the candidates
  are drawn from the matching memories only.
- **When it exists.** `openSqliteStore({ vectorIndex })`: `auto` (the default) builds it when an
  open that may migrate finds at least `binaryAutoThreshold` (100,000) searchable vectors and keeps
  it from then on; `binary` builds it now; `int8` drops it. The build reads the int8 vectors (no
  vendor is called, nothing else changes), prints "Building the binary vector index (N vectors)…"
  and runs in one transaction, waiting up to 60 seconds for another connection's write lock. A
  process killed during it leaves the store as it was. Every write after that keeps it in step:
  `upsert`, `forget`, `coldPut`, `setTier` and `reembedSqliteStore`. A cold memory has no code.
- **The writer guard.** Version 6 adds triggers on `memories` that call a function only Oort 0.9.0
  or newer defines, so an Oort that started before the upgrade (an MCP server, a daemon) fails on
  its next write, changing nothing, instead of writing memories the binary index would not hold. A
  connection it already has can still read. Restart it after the upgrade.
- **Migration.** Opening a version 5 store adds the guard in one transaction; nothing else is
  rewritten, and the binary index follows the rules above. It takes no copy first, unlike the
  earlier migrations: version 6 only adds (triggers and an index built from the int8 vectors) and
  `downgradeSqliteStore({ to: 5 })` goes back without loss, so a plaintext copy of every memory,
  which `forget` would never reach, is not worth keeping. A version 4 store goes up through 5 to 6 in
  one transaction with only version 5's `pre-v5` copy. `migrate: false` refuses a version 5 (or older) store with
  `StoreMigrationRequiredError` and never builds or drops the index. An Oort older than 0.9.0
  refuses a version 6 store without changing it, as every version refuses a newer schema.
  `sqliteVectorIndex(path)` says which index a store searches and how many vectors, read-only.

A stored place that does not parse or does not pass `checkPlace` (from a crafted or damaged copy
of the database, such as a negative size or a null pose) is handled the same way everywhere:

- **`near`** never returns it. The exact distance check checks the place first, and a place that
  fails has no distance, so the recall goes on without it.
- **Reads** (`get`, `list`, recall hits, and so exports) return the memory without its place, so
  nothing hands back a place that an import would refuse.
- **`within`** matches the separately stored path column (`place_node`), not the JSON place. A
  memory whose place fails the check can still be found by `within` if that column holds a
  matching path; it is returned without its place.
- **A missing R\*Tree** is rebuilt on open from the stored places, each checked with `checkPlace`
  as a write is. Places that fail are left out of the index, the open does not fail, and the store
  logs one line: "sqlite store: N stored places failed the place check and are not searchable by
  near".

Schema version 7 (the RaBitQ index, CON-25; Oort 0.10.0 or newer) adds a third, optional dense
index, and moves the writer guard on.

- **The RaBitQ index.** Four ordinary tables, present only while the store has the index:
  `memories_rq` (per hot or warm memory with a vector, keyed by `memories.rid`: the node, project
  and author keys, a 1-bit code of the vector's rotated residual against the index's centroid,
  three float32 factors, and the change number of its last write), `memories_rq_vec` (the int8
  vector again, read to rescore), `memories_rq_gone` (the row ids removed, with their change
  numbers, for the last 100,000 changes) and `memories_rq_meta` (the change counter, the build's
  generation, centroid and size, and while it is being built its state and progress). A process
  that searches loads the codes into memory on its first dense query and applies later changes
  from the change counter before each one, and every 30 seconds while loaded
  (`rabitqRefreshMs`), so a memory forgotten by another process leaves its engine without a
  search. The timer holds the handle weakly: a handle dropped without `close()` is collected, and
  its engine zeroed. A refresh that fails half-way empties the engine, and the next one loads it whole. A
  vector with no direction (all zeros) is never indexed, and a dense query with no direction
  returns nothing from this index. A dense query
  estimates each vector's cosine from a 4-bit copy of the query, with an error bound, keeps the
  vectors whose upper bound reaches the k-th best lower bound, and rescores them with their int8
  vectors, best upper bound first, until the next upper bound is below the k-th exact score or
  `10 × k` have been read. `dense` returns the int8 cosine either way; a memory can be missed when
  its estimate was more than 1.9 standard errors too low, or when the `10 × k` budget ran out
  first. Grants, `project`, the author and a spatial filter apply before the candidates are
  chosen, and again in the rescoring query.
- **When it exists.** `openSqliteStore({ vectorIndex: 'rabitq' })` starts it on an open that may
  migrate, in the migration's transaction (the tables, and a centroid from a sample of up to
  20,000 vectors), and drops a binary index. The same open then indexes the int8 vectors in
  committed batches of 10,000 ("Building the RaBitQ vector index (N vectors)…"). Until the last
  batch commits, dense search on every handle scans int8, and writes keep the partial index in
  step; a process killed during the build keeps the migration and the batches done, and the next
  open that may migrate goes on from there. `rabitqBuildBatches` caps how many batches an open
  commits before it returns (the CLI passes 2 for the MCP server and the SDK, 0 for `oort doctor`);
  a build with nothing left is marked done whatever the cap. `binary` and `int8` drop it; `auto` keeps it and never
  builds or rebuilds it. No open rebuilds it: once the store holds four times the vectors it was
  built from (and at least 1,000), `sqliteVectorIndex(path)` says `recentreDue`, and
  `reindexSqliteStore` (`oort reindex`) rebuilds it with a new centroid, in the same batches.
  `rabitqMaxLoad` keeps a handle from loading an index larger than that many vectors (it scans
  int8 instead); the CLI's in-process hooks set 50,000. Every write keeps it in step in the same
  transaction: `upsert`,
  `upsertMany`, `forget`, `coldPut`, `coldPutMany`, `setTier` and `reembedSqliteStore`.
  `forget` deletes the code, factors, keys and int8 copy, and leaves only the row id and a change
  number in `memories_rq_gone`.
- **The engine.** A native engine (Rust, through napi-rs) ships in the package for macOS arm64 and
  Linux x64 and arm64 (glibc); elsewhere, when it does not load, or with `OORT_RABITQ_NATIVE=0`,
  the same index runs in TypeScript with the same results. `rabitqEngine: 'native' |
  'typescript'` forces one; `loadNativeRabitq()` says why the native one is missing.
  `onDenseStats` reports each dense query's index, candidates, reads, and whether the budget
  stopped it.
- **Migration and the guard.** Opening a version 6 store swaps the writer guard's triggers to a
  function only this version defines (so an Oort that predates the index fails on its next write,
  changing nothing) and builds the index when asked; it takes no copy. Older stores go up through
  5 and 6 in the same transaction. `migrate: false` refuses a version 6 (or older) store with
  `StoreMigrationRequiredError`, and never builds, rebuilds or drops the index, nor goes on with
  a build. `sqliteVectorIndex(path)` reports `rabitq` for such a store, with `building` while a
  build is under way.

Opening a version 1 store migrates it in one transaction: every memory becomes its owner's Planet
(`agent_id` moves to `author_agent_id`), row ids, FTS rows, cursors and cold blobs are kept, and the
vector table is rebuilt from the stored embeddings.

- **A copy first, every time.** Before the migration's transaction starts, the store copies the
  database (with `VACUUM INTO`, so the WAL is included) to a new owner-only file
  `<path>.pre-v2.<UTC time>`: written to a randomly named temporary file, fsynced, reopened to check
  it holds as many memories as the store, then renamed into place. If the copy fails, the open fails
  with a message saying so, and nothing changes. The three newest copies are kept, plus the oldest
  (the original version 1 store). `listBackups(path, 'pre-v2')` lists them. Cold blobs are not
  copied: no migration changes them.
- **Not in a hook.** `openSqliteStore({ ..., migrate: false })` never migrates: an older store makes
  it reject with `StoreMigrationRequiredError`, changing nothing. The Claude Code hooks open the
  store this way; finding an older store they skip recall and saving for that turn, exit 0, and
  print one line on stderr: "Oort is upgrading its store; run `oort doctor` once, then restart any
  Oort MCP server started before the upgrade". SessionStart, or the next prompt, also tells the
  person (`systemMessage`). Every other `oort` command and the MCP server migrate on open;
  `oort doctor` reports the migration and where the copy is.
- **A newer store.** Every open of a store at a higher schema version than this Oort's rejects with
  `StoreNewerError` (`found`, `supported`), changing nothing and before it takes a lock. Only an
  Oort at least as new as the one that upgraded it can open it (`oort update`). An `oort` command
  that migrates the store warns when the Claude Code hooks run an older copy.
- **Rows the migration cannot place.** A version 1 row with an empty org, customer or agent id
  (grants never allowed one, the 0.1.0 store did not check) has no owner or author to give it, so
  the migration refuses, naming how many such rows there are, and changes nothing. Export or delete
  them with Oort 0.2.x, then open the store again.

Schema version 8 (memory links, CON-148) adds three tables and two columns:

- `nodes`: each node key as a small integer.
- `memory_entities (node_id, entity_key, memory_rid)`: the entity index of current memories.
- `memory_links (kind, node_id, a_rid, b_rid, access_log, asserted_by, agent_id, created_at)`:
  `explicit`, `distilledFrom`, `recalledWith` and `blocked` rows, `a_rid < b_rid` for undirected
  kinds. No row holds text.
- `memories.session_id` and `memories.episode_seq`: a memory's place in its session.

Its indexes (`LINK_INDEXES`): `memories_episode` over the node's columns, then `session_id` and
`episode_seq`, for memories with a session; `memory_links_a` and `memory_links_b` over one end,
the kind and who asserted the link; `memory_links_by` over the kind and who asserted it. A store
that an earlier build of version 8 created with other definitions has them replaced on its next
open that may migrate (no row is rewritten); `migrate: false` refuses such a store with
`StoreMigrationRequiredError` until then.

Every row of the new tables references its memory with `ON DELETE CASCADE`. Opening a version 7
store creates them and fills `nodes`, `memory_entities`, `session_id` and `episode_seq` from the
stored rows in one transaction, without a copy (nothing existing is rewritten); a failure leaves
version 7 exactly. `migrate: false` refuses it with `StoreMigrationRequiredError`. The guard
triggers now call `oort_writer_v8()`, so an Oort that predates version 8 fails on its next write
(`no such function: oort_writer_v8`) instead of writing a memory without its index rows.
`downgradeSqliteStore({ path, to: 7 })` drops the link schema and restores version 7's guard; it
refuses, before taking its copy, while any `explicit`, `distilledFrom` or `blocked` row exists.
`oort unlink` is not a way to clear them: unlinking a pair that shares an entity or a session
leaves a block. `downgradeSqliteStore({ path, to: 7, dropLinks: true })` deletes every link and
block on purpose and goes down; the `pre-downgrade` copy it takes first still holds them. Learned
`recalledWith` rows are always dropped. Forgetting the last memory of a node deletes the node's
row in `nodes`, which names an org, customer, agent or run.

Schema version 9 (CON-159) changes how the lexical index deletes a row. Up to version 8,
`memories_fts2` was a contentless FTS5 table with `contentless_delete = 1`: a delete by rowid
left a tombstone, and the row's terms stayed in the index's segments until a merge, so `forget`
merged the whole index (`optimize`) under the write lock, which took longer as the store grew. In
version 9 it is a plain contentless table (`content = ''`) with FTS5's persistent `secure-delete`
option on, and a new table, `memories_indexed (rid, text, stub, entities)`, holds the exact
strings each memory's index row was written with (core's `tokenizeLexical` output joined by
spaces; `text` empty for a cold memory). Every delete and rewrite reads them there and hands them
to FTS5's `'delete'` command. They are never computed again from the stored text: a later
tokeniser, ICU or Unicode version could give other tokens, and then the old terms would stay in
the index. The page keys FTS5 keeps in `memories_fts2_idx` are the one thing such a delete does
not rewrite: a write transaction that deleted a term checks, before it commits, whether a key is
a prefix of that term and of no live term, and only then merges the index, so no key keeps part
of a forgotten word. It compares bytes, so a key that ends inside a character (common in CJK text)
is checked as exactly as any other. The deleted terms are the ones FTS5's tokenizer stored, which
can differ from the stored tokens (it folds a final sigma to σ): the deleted strings go through a
contentless FTS5 table with the same tokenizer in an in-memory database each connection attaches,
which is emptied before the transaction ends. A write that finds a stored memory with no row in
`memories_indexed`, which only a bug leaves, rebuilds the whole index from the stored rows in the
same transaction and logs that it did, whichever process writes (a hook or an MCP server that never
migrates included). An index whose `secure-delete` option is off, or that has no `memories_indexed`,
is rebuilt by the next open that may migrate. Opening a version 8 store (or an older one, on its way
up) rebuilds the index in one transaction, with the
same "Rebuilding the search index (N memories)…" line and 60-second wait as version 4, and swaps
the guard triggers to `oort_writer_v9()`; it takes no copy, since nothing is lost going back.
As at version 4, the rebuilt index's BM25 totals count the live rows only, so lexical scores
shift once; from then on a deleted or rewritten row is subtracted from them.
`migrate: false` refuses a version 8 store with `StoreMigrationRequiredError`, and a version 9
store whose index needs that rebuild the same way. Once a row has been deleted with
`secure-delete` on, the table may no longer be read or written by any FTS5 older than SQLite
3.42.0; the store's own SQLite (better-sqlite3) is newer. `downgradeSqliteStore({ path, to: 8 })`
rebuilds the index as version 8's, drops `memories_indexed` and puts version 8's guard back. A
downgrade runs with `secure_delete` and truncates the WAL when it is done, so the tables it drops
or rebuilds leave no words in free pages.

Schema version 10 (event time) adds one nullable column, `occurred`: the JSON
`Memory.occurred` (see [Event time](#event-time)). A table, `memory_occurred (memory_rid, from_ms,
to_ms, stated, long)`, holds one row per occurrence, rewritten with the memory and deleted with it
(a foreign key with `ON DELETE CASCADE`). `long` is 1 for an occurrence longer than 32 days (a
season, a year, "the past few months"). The index `memory_occurred_from (long, from_ms, to_ms,
stated, memory_rid)` serves the range read as two index ranges: short occurrences that start at
most 32 days before the range, and long ones that start at most 367 days before it (no occurrence
is longer), each filtered on `to_ms` inside the index. A read for one day so walks about a month of
rows, not a year of them.

Opening a version 9 store (or an older one, on its way up) adds them in one transaction and swaps
the guard triggers to `oort_writer_v10()`. It reads each memory's event time again from its text,
in UTC, against the time the text was written: its `createdAt`, or its `updatedAt` for a memory
that was refined (a refine rewrites the text). A text the reader fails on keeps only the day it was
written, so one memory cannot keep the store from opening. It takes no copy. `migrate: false`
refuses a version 9 store with `StoreMigrationRequiredError`.

`downgradeSqliteStore({ path, to: 9 })` drops the column, the table and its indexes and puts
version 9's guard back. Event time does not survive a trip down to 9 and back up: it is read
again from the text, so what the text alone does not give is lost. That is the turn's UTC offset,
the turn's own time when it differs from the memory's timestamps, and any `occurred` an SDK caller
or a version 2 import set.

`downgradeSqliteStore({ path })` takes a store back to version 1 for Oort 0.2.x,
`downgradeSqliteStore({ path, to: 2 })` to version 2 for Oort 0.3 to 0.5, and `{ path, to: 3 }` to
version 3 for Oort before tokeniser v2 (the lexical index is rebuilt with tokeniser v1, as
`memories_fts` again), `{ path, to: 4 }` to version 4 for Oort 0.6.1 to 0.8 (the place columns
and the R*Tree are dropped), `{ path, to: 5 }` to version 5 (the binary index and the writer
guard are dropped; the int8 vectors were never moved), `{ path, to: 6 }` to version 6 (the
RaBitQ index is dropped and version 6's guard restored), `{ path, to: 7 }` to version 7 (above),
`{ path, to: 8 }` to version 8 (the lexical index is rebuilt as version 8's), and `{ path, to: 9 }`
to version 9 (event time is dropped, and read again from text on the way back up). Opening a store never goes down: migrations only roll forward. It first
copies the database to `<path>.pre-downgrade.<UTC time>` (the three newest are kept), and refuses
while the store holds anything the target version cannot represent (for version 4 and below, any
memory with a place; for version 2, also any judgment; for
version 1, also any memory outside the Planet, an author with an account, or provenance). **Run it
with no other Oort process open**: no Claude Code session with Oort hooks, no MCP server, no drain.
Any of them would fail on the changed schema, and the next `oort` command migrates the store
straight back up.

## Testing a store

A store with `links: true` also runs `linksConformance(name, make, probe)` from the same module.
`probe(store)` returns a `LinksProbe` that reads the store's own entity, link and episode rows, so
the suite can prove what is left behind. It covers the cascade on forget, upsert keeping links,
superseded and expired memories leaving the entity index, the same-node and no-`hive` rules,
grant filtering of `linksOf`, and `neighbours`: its kinds and weights, hubs, the grant, node and
`hive` rules, blocks, ended memories, the place filter, the budget, the caps, and that rows outside
a reader's grant change nothing for that reader.

A store with `upsertManyIfUnchanged` can also run `forgetDatesConformance(name, make, options)`: a
whole forget over fixed cases and random chains of dated memories, after which no day that only the
forgotten text stated may be left. `options.chains` is the number of chains (600 when not set).
`options.raw(store)` returns all your store keeps as text, with its times as ISO dates, so that a
date in a table of its own is found too.

`@oortmem/core/store-conformance` exports `storeConformance(name, make)`. It runs the contract
tests and the isolation suite:

- every method, against memories in every other scope and at every other level, once as the
  narrowest grant and once as `localGrant`, which may reach only the shared Planet and its own
  agent's Star (another agent's Star stays out of reach, warm and cold);
- a seeded non-interference property, with single-node grants, multi-node grants, and two agents of
  one person, where nothing the second agent does through its own Star reaches the first
  (`OORT_ISOLATION_SEEDS` raises the number of seeds);
- separator and empty-grant edge cases;
- levels: every address round-trips, illegal ones are refused, node-pattern grants see exactly
  their nodes, the local grants see the Planet and their own Star only, and data written before
  levels reads back unchanged.
