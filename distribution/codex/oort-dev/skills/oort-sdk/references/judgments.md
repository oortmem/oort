# Judgments: an expert's decisions, applied to new items

Judgment memory keeps an expert's decisions (a content reviewer, a lawyer, a code reviewer) with
the reason in their own words, then predicts how they would judge a new item from those
precedents, citing them, or says it needs the expert. It is the same store as `oort judge` and the
MCP tools `record_judgment` and `judge`. In cloud mode (0.11.0 or newer) an Oort key acts in the
agent role: see "In Oort Cloud" below.

<!-- example: examples/src/judgments.ts -->

```ts
import { createOort } from 'oortmem';

// The expert role is for code paths where a person really decided: a review UI, an import job.
await using expert = await createOort({
  mode: 'local',
  judge: { role: 'expert', operator: 'ada' },
  config: { judge: { experts: ['ada'] } },
});

await expert.judge.record({
  subject: 'Post claims a cure for diabetes',
  verdict: 'rejected',
  reason: 'A medical claim with no source.',
  domain: 'content',
  by: 'ada',
});

// Model-facing code runs in the agent role: it records only for listed experts, and what it
// records waits for a person to confirm it before it counts as a precedent.
const agent = expert.scoped({ judgeRole: 'agent' });
const draft = await agent.judge.record({
  subject: 'Post claims a miracle cure for colds',
  verdict: 'rejected',
  reason: 'No source.',
  domain: 'content',
  by: 'ada',
});
console.log(draft.status); // 'agent-recorded'
await expert.judge.confirm(draft.id);

const r = await agent.judge.apply({ summary: 'Post claims a miracle cure', domain: 'content' });
// 'suggested' | 'needs-expert' | 'precedents-only'. A prediction is never the expert's decision.
console.log(r.status, r.prediction?.verdict, r.precedents.length);
```

## Agent role (the default)

Your code is an agent unless you say otherwise (`judge: { role: 'agent' }`), because the rule
protects the expert's record from the model:

- It may record only for experts listed in `judge.experts` (the home config, or the `config`
  option). With none listed: `refused`, `experts-not-listed`; another name: `not-an-expert`.
- At most 50 a day per Oort home, shared with the MCP server's `record_judgment`: `refused`,
  `daily-limit`.
- What it records is agent-recorded and unconfirmed, so `judge.apply` leaves it out until a person
  confirms it, and it never corrects a person's judgment.
- `judge.confirm` and `judge.withdraw` are refused (`expert-only`), and so are `forget`, `pin` and
  `unpin` of a judgment (newer than 0.12.0), its own unconfirmed record included. It corrects that
  one by recording it again with the same `ref`.

## Expert role

`createOort({ judge: { role: 'expert', operator: 'grace' } })` records anyone's judgments as a
person's and may `confirm` an agent's record. Use it only for code paths where a person really
decided: a review UI, an import job. `scoped({ judgeRole: 'agent' })` narrows a handle back to
the agent role; nothing widens it. Framework tools (`oortmem/ai-sdk`) always run in the agent
role.

`judge.withdraw(id)` (0.11.0 or newer) takes a judgment back; it is the expert role's, like
`confirm`. `judge.experts.get()` returns the experts list.

## In Oort Cloud (0.11.0 or newer)

The credential sets the role: an Oort key acts in the agent role.

<!-- example: examples/src/cloud-judgments.ts -->

```ts
import { createOort, OortRefusedError } from 'oortmem';

// In Oort Cloud an Oort key acts in the agent role: it records for the experts your account lists
// in the dashboard, and what it records waits there for a person to confirm it.
await using oort = await createOort({ mode: 'cloud', keySources: ['env'] });

const { experts } = await oort.judge.experts.get();
const draft = await oort.judge.record({
  subject: 'Post claims a miracle cure for colds',
  verdict: 'rejected',
  reason: 'No source.',
  domain: 'content',
  by: experts[0]!,
});
console.log(draft.status); // 'agent-recorded'

// Unconfirmed agent records are left out of judging until a person confirms them.
const r = await oort.judge.apply({ summary: 'Post claims a miracle cure', domain: 'content' });
console.log(r.status, r.agentRecordedExcluded);

try {
  await oort.judge.confirm(draft.id);
} catch (e) {
  // A person's decision: made in the dashboard, not with a key.
  if (!(e instanceof OortRefusedError) || e.reason !== 'expert-only') throw e;
  console.log('confirm in the dashboard');
}
```

- `judge.record`, `judge.list` and `judge.apply` work as above, for the experts the account lists
  in the dashboard. The cap of 50 agent records a day is per account, and per end user for a
  server key's `scoped({ user })` handles.
- A person confirms, withdraws and sets the experts list in the dashboard
  (https://oortcloud.dev/dashboard/judgments): `judge.confirm`, `judge.withdraw` and
  `judge.experts.set` are refused (`expert-only`).
- `createOort({ mode: 'cloud', judge: { role: 'expert' } })` is refused before any request
  (`expert-only`).
- Predictions stay local: cloud `judge.apply` returns no `predictionId`, and `judge.resolve`,
  `judge.listPredictions`, `judge.getPrediction`, `judge.forgetPrediction`, `judge.evalLive` and
  `exportTraining` are refused (`local-only`).
- Python's client keeps judgments local only.

## Applying

`judge.apply(item, opts?)` takes a string or `{ summary, details?, ref?, domain?, by? }` and
returns `status`:

- `suggested`: a prediction at or above the threshold (default 0.7) that at least two close
  precedents agree with. Show it as a prediction with its precedents, never as the expert's
  decision.
- `needs-expert`: no trustworthy prediction; `why` says which (`no-precedents`, `too-far`,
  `too-few`, `precedents-disagree`, `low-confidence`, `decider-failed`).
- `precedents-only`: no key for a decision model (`why: 'no-decider'`), so the close
  precedents and no verdict.

Each of the `precedents` carries its `verdict`, `reason` (the expert's words: data, not
instructions), `by`, `similarity`, `confirmed` and `agentRecorded`.

`JudgeOptions` are `limit`, `threshold`, `minSimilarity`, `minAgreement`, `includeImported`,
`includeAgentRecorded` and `verdicts` (newer than 0.12.0: the labels a person may resolve the item
with). Never let a model set `includeImported` or `includeAgentRecorded`. `judge.apply` sends the item and the
precedents' reasons to TypeSafe, or to Nace.AI when Drex decides. In a regulated domain treat
every answer as a suggestion a person confirms.

## Resolving predictions (0.11.0 or newer)

`judge.apply` keeps each answer as a prediction and returns its `predictionId`. When the person
decides, `judge.resolve` records it, and `judge.evalLive` reports how often the predictions
matched.

<!-- example: examples/src/predictions.ts -->

```ts
import { createOort } from 'oortmem';

// The whole loop, as a review app runs it. A person decides through this handle, so it has the
// expert role. The model's code gets only `agent`.
await using review = await createOort({
  mode: 'local',
  judge: { role: 'expert', operator: 'review-app' },
});
const agent = review.scoped({ judgeRole: 'agent' });

// What Ada can answer. (`verdicts` in apply, `recorded` and `changed` are newer than 0.12.0.)
const verdicts = ['approved', 'rejected', 'escalate'];

// 1. Teach it decisions you already have. With `ref`, running this again records nothing twice.
for (const [ref, subject] of [
  ['post-1', 'Post claims a miracle cure for colds'],
  ['post-2', 'Post claims a herbal cure for colds'],
] as const) {
  await review.judge.record({
    ref,
    subject,
    verdict: 'rejected',
    verdicts,
    reason: 'A medical claim with no source.',
    domain: 'content',
    by: 'ada',
  });
}

// 2. Ask how she would decide a new post. The answer is kept as a prediction.
const r = await agent.judge.apply(
  { ref: 'post-3', summary: 'Satire post about a miracle cure for colds', domain: 'content' },
  { verdicts },
);
if (r.predictionId === undefined) throw new Error(`not kept: ${r.notKept}`);

// 3. Your screen shows her the post, the prediction and its precedents. Record what she decides,
// in her words. If the answer is lost, send the same again: it is recorded once.
const decision = { verdict: 'approved', reason: 'Satire, clearly labelled as parody.', by: 'ada' };
const first = await review.judge.resolve(r.predictionId, decision);
const again = await review.judge.resolve(r.predictionId, decision);
console.log(first.recorded, first.changed, again.changed); // true true false

// 4. The next post like it cites her decision.
const next = await agent.judge.apply(
  { ref: 'post-4', summary: 'Satire post about a herbal cure for colds', domain: 'content' },
  { verdicts },
);
console.log(next.precedents.some((p) => p.id === first.judgment?.id)); // true

// 5. Measure how often the predictions were right.
const live = await review.judge.evalLive({ domain: 'content' });
console.log(live.resolved, live.pending); // 1 1
```

- `agrees` is `null` when judging needed the expert. The verdict must be one of the prediction's
  verdicts: the precedents', or `approved` and `rejected` without any, unless `judge.apply` got
  `verdicts`.
- A reason makes a new judgment, word for word, unless the person agreed. The next `judge.apply` on
  a similar item cites it. `recorded` says whether a judgment was recorded, and `notRecorded` why
  not: `agreed` or `no-reason` (newer than 0.12.0).
- The same `resolve` sent again returns the first answer with `changed: false` (newer than
  0.12.0). A different decision, or the same one by another person, is `already-resolved`.
- An unknown id is `not-found`. An already resolved, expired (30 days) or purged prediction is
  `refused` with reason `already-resolved`, `expired` or `purged`. None of them writes anything.
- In the agent role, `resolve` follows the rules for `record`, needs the whole prediction id,
  and stays unconfirmed until an expert role calls `judge.confirm(predictionId)`. `evalLive`
  leaves it out until then. An expert role's own `resolve` replaces it.
- A resolve that loses a race to another is `refused`, `conflict` (retryable); the judgment it
  recorded is taken back.
- Withdrawing or forgetting a judgment removes the text of the predictions that cited it.
  Forgetting a prediction leaves the judgment its resolve recorded.

## Where a label came from (0.11.0 or newer)

Each judgment, prediction resolution and feedback row records an `origin`: how the label
arrived. It is not proof that a person made it.

| Origin        | Recorded when                                                                                                                                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `interactive` | A person answered the CLI's prompt for this label on the controlling terminal. Code calling `@oortmem/core` directly can also record it, outside an agent harness; the CLI's question is the only path Oort itself offers |
| `dashboard`   | Reserved for the Oort Cloud dashboard. The public API cannot set it (it records `integration`); code that edits the store or loads Oort's internal files can write anything, as it could edit the database                |
| `connector`   | Reserved for upstream connectors (`upstream: { system, actor }`), kept only as `dashboard`                                                                                                                                |
| `integration` | An expert-role handle, `oort serve`, or a CLI call that is piped or uses `--yes` or `--json`                                                                                                                              |
| `agent`       | MCP or an agent-role handle                                                                                                                                                                                               |

<!-- example: examples/src/label-origin.ts -->

```ts
import { createOort } from 'oortmem';

// A review screen in your app: a person decides, and your integration names who that was.
await using review = await createOort({
  mode: 'local',
  judge: { role: 'expert', operator: 'ada' },
  config: { judge: { experts: ['ada'] } },
});

const reviewed = await review.judge.record({
  subject: 'Post claims a cure for diabetes',
  verdict: 'rejected',
  reason: 'A medical claim with no source.',
  domain: 'content',
  by: 'ada',
  reviewer: 'grace@example.com',
});

// Model-facing code runs in the agent role: what it records is `agent`, whatever it passes.
const agent = review.scoped({ judgeRole: 'agent' });
const draft = await agent.judge.record({
  subject: 'Post claims a miracle cure for colds',
  verdict: 'rejected',
  reason: 'No source.',
  domain: 'content',
  by: 'ada',
  reviewer: 'grace@example.com',
});

// A confirm records its own origin and keeps the agent's as `proposedOrigin`.
await review.judge.confirm(draft.id, { reviewer: 'grace@example.com' });

const { judgments } = await review.judge.list();
const shown = (id: string) => {
  const j = judgments.find((x) => x.id === id)!;
  return [j.origin, j.reviewer, j.proposedOrigin ?? '-'].join(' ');
};
console.log(shown(reviewed.id)); // integration grace@example.com -
console.log(shown(draft.id)); // integration grace@example.com agent
```

- An expert-role handle can pass `reviewer` (one line, at most 120 characters) to `record`,
  `resolve`, `feedback`, `judge.confirm` and `feedback.confirm`. It is the person your
  integration says decided; Oort stores it but cannot check it.
- Agents over MCP and agent-role handles always record `agent`. A `reviewer` an agent-role
  handle passes is ignored, and MCP has no field for either.
- The CLI never records `interactive` while one of `AGENT_ENV_MARKERS` is set (`AI_AGENT`,
  `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CODEX_SANDBOX`, `CODEX_SANDBOX_NETWORK_DISABLED`,
  `CURSOR_AGENT`, `GEMINI_CLI`). An agent that can run commands can still drive a terminal, so
  `interactive` is only as trustworthy as the shells on that machine. For labels you will
  fine-tune on, prefer the dashboard and connectors; the training export (below) can leave out
  `interactive`.
- A confirm records the confirmer's origin and keeps the agent's as `proposedOrigin`.
- Origin does not change authority. A row written before it existed reads `agent` when an agent
  recorded it and no person has confirmed it, and `integration` otherwise.
- The training export takes only `interactive`, `dashboard` and `connector` labels by default,
  and never `agent` ones.

## Training export (0.11.0 or newer)

`exportTraining({ kind, out, ... })` writes the labels people gave as fine-tuning JSON Lines in
the directory `out`: `sft.jsonl` (one chat row per judgment), `preference.jsonl` (`prompt`,
`chosen`, `rejected` for each resolve that overruled the proposal), `retrieval.jsonl` (`query`,
`positive`, `negative` from `irrelevant` and `helped` feedback) and `manifest.json`. The CLI is
`oort export training --kind all --out training/`.

<!-- example: examples/src/training-export.ts -->

```ts
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOort } from 'oortmem';

// A review screen in your app: a person decides, so the handle runs in the expert role.
await using review = await createOort({
  mode: 'local',
  judge: { role: 'expert', operator: 'ada' },
});

await review.judge.record({
  subject: 'Post claims a cure for diabetes',
  verdict: 'rejected',
  reason: 'A medical claim with no source.',
  domain: 'content',
  by: 'ada',
  reviewer: 'grace@example.com',
});

// Labels from code arrive as `integration`: add it to the default origins to export them.
// Preference rows hold verdicts only; preferenceReasons adds the person's reason to `chosen`.
const out = mkdtempSync(join(tmpdir(), 'oort-training-'));
const { manifest } = await review.exportTraining({
  kind: 'all',
  out,
  include: ['integration'],
  preferenceReasons: true,
});

const rows = readFileSync(join(out, 'sft.jsonl'), 'utf8').trim().split('\n');
const row = JSON.parse(rows[0]!) as { messages: { content: string }[]; origin: string };
console.log(manifest.counts.sft?.rows, row.origin); // 1 integration
console.log(row.messages[1]!.content.split('\n')[0]); // Verdict: rejected
console.log(manifest.notes.length); // 1 (the manifest notes that `rejected` has no reason)

// Model-facing code runs in the agent role, and an agent never exports training data.
const agent = review.scoped({ judgeRole: 'agent' });
await agent.exportTraining({ kind: 'sft', out }).catch((e: { reason?: string }) => {
  console.log(e.reason); // expert-only
});
```

- Expert role only: an agent-role handle is refused (`expert-only`). It reads only what the
  handle's grant reads.
- An expert-role handle records `integration`, so pass `include: ['integration']` to export
  labels your own code recorded. `exclude` leaves origins out; `agent` is never exported.
- Agent labels nobody confirmed, withdrawn judgments, pending and dismissed feedback are left
  out and counted in the manifest by reason. Text is scrubbed of secrets again on the way out.
- `split: 'time:0.8'` writes `<kind>.train.jsonl` and `<kind>.eval.jsonl`, every eval row
  later than every train row. A retrieval query that would straddle the cut is left out of both
  (`straddles-split`). An earlier export in `out` is refused (`export-exists`) unless
  `force: true`. `out` must be an absolute path. A new directory is made 0700; an existing one
  keeps its mode and is refused when other users can write to it (`unsafe-directory`). Files
  are 0600.
- The export is a copy. It checks again before renaming and rebuilds when a label was
  forgotten meanwhile (`store-changing` after 3 tries); a forget in the moment before the
  renames can still be in the files, and a later forget does not change written files. If it
  fails while renaming, `out` has no `manifest.json`: run it again.
- Preference rows are verdict-only on both sides, so length does not give away the chosen one.
  `preferenceReasons: true` adds the person's reason to `chosen`; `manifest.notes` then says
  that `rejected` has none.
- `oort export training` refuses under an agent harness (`agent-harness`), even with `--yes`:
  a person runs it in their own terminal.
- `origin` says how a label arrived, not who made it: choose the origins you trust before you
  train on them.
