# Using Oort with Claude Code

`oort setup` installs the hooks below and can also connect the MCP server
(`oort connect claude-code`). Every command and flag is in `docs/cli.md`.

## Provider keys

Oort needs a key for each of three jobs: embed and rerank, decide, and write. For each key, an environment variable wins when it
is set and non-empty; otherwise Oort reads the macOS Keychain.

| Provider    | Environment variable | Keychain item      | Used for              |
| ----------- | -------------------- | ------------------ | --------------------- |
| `voyage`    | `VOYAGE_API_KEY`     | `oort.voyage`      | embed and rerank      |
| `typesafe`  | `TYPESAFE_API_KEY`   | `oort.typesafe`    | decide, with Jev      |
| `nace`      | `NACE_API_KEY`       | `oort.nace`        | decide, if you [chose Drex](cli.md#who-decides-jev-or-drex) |
| `anthropic` | `ANTHROPIC_API_KEY`  | `oort.anthropic`   | write                 |

The Keychain is the recommended place (macOS only for now; Linux and Windows
are tracked in CON-55):

```sh
oort keys set voyage      # the Keychain prompts for the value (hidden input)
oort keys list            # voyage: keychain / env / missing; never a value
oort keys rm voyage
```

`oort keys set` runs `/usr/bin/security add-generic-password` with `-w` as the
last argument, so `security` asks for the key itself: it never appears in
argv, in Oort's process or in shell history. Items are stored under the
service `oort.<provider>` and your OS username.

### Do not export `ANTHROPIC_API_KEY` globally

Claude Code reads `ANTHROPIC_API_KEY` too. If you use Claude Code on a
subscription and export that variable in your shell profile, Claude Code
bills the API instead of the subscription. Store the key with
`oort keys set anthropic` instead, and leave the variable unset. Export it
only for a single command when you need to: `ANTHROPIC_API_KEY=... oort observe ...`.

Set `OORT_NO_KEYCHAIN=1` to make Oort ignore the Keychain entirely.

## Oort Cloud mode

After `oort cloud use` (Oort Pro), the hooks recall from and save to your Oort Cloud account
instead of `~/.oort/oort.sqlite`. Nothing else changes for Claude Code:

- UserPromptSubmit and SessionStart ask the cloud and inject what it returns. A cloud timeout or
  error injects nothing (the hook log shows `degraded: ["cloud-timeout"]` or `["cloud-error"]`);
  the hook never falls back to the local store.
- SessionStart injects your pinned memories, then the hot tier.
- Stop still only queues turns locally and starts the drain. The drain sends them to the cloud and
  keeps them queued while the account cannot save. Each turn carries a stable `turnRef`, so a retry
  after a crash never saves it twice.
- The hook log keeps counts and timings only, never prompt or memory text.

See `docs/cli.md` for `oort cloud import`, which uploads the memories you already have.

## When memory is off

A hook never blocks Claude Code: whatever goes wrong, it exits 0. So that an outage does not go
unnoticed, you get one line in the session (`systemMessage`: Claude Code shows it to you and keeps
it out of the model's context). SessionStart shows it. When it starts during a session, the next
prompt that fails or the next Stop shows it. Each session is told once. Only when memory is off
altogether does a session you resume say so again. A session whose own transcript cannot be read
hears that as well.

`oort serve` can go on answering prompts from the store it has open while saving fails. An open
session then hears from its Stop hook that Oort is not saving new turns, and a new one at its start.
One failed Stop is enough when the store itself confirms the cause. The line from a Stop does not
make Claude continue.

| What happened | The line says to run |
| --- | --- |
| A newer Oort upgraded your memory store, and the Oort your hooks run cannot read it | `oort update` |
| The store waits for its upgrade (the hooks never do it themselves) | `oort doctor` |
| The store or the config does not open for another reason, named by a short code such as `SQLITE_NOTADB` | `oort doctor` |
| The last three prompts, session starts or saves all failed, within a day, or nothing has been saved for over a day | what fits the reason it names: `oort login` when you are not signed in to Oort Cloud, your account page when your plan is not active or has reached a limit, your Nace.AI key or account when it refuses one of them and [Drex decides](cli.md#who-decides-jev-or-drex), else `oort doctor` |
| The transcript of one session could not be read at its last three saves, whatever other sessions do. Only that session says so, and `oort doctor` names it | `oort import claude-code` when it takes too long to read (`TRANSCRIPT_TOO_SLOW`), else `oort doctor`. The import does not work with Oort Cloud: there a new session is saved as usual, and the turns of this one stay in its transcript |

Your memories stay in the store in each case. `~/.oort/logs/hooks.log` has every run with its
`outcome`, such as `degraded:store-newer` with both schema versions in `counts`, and `error`, a code
or class name. It never holds an error's message. A Stop that cannot read its session's transcript
has the outcome `transcript-unreadable`. `no-transcript` is no failure: the session keeps none.

**Turns from while memory was off.** They are still in Claude Code's own transcripts:

- A session you continue catches up by itself, with at most its newest 300 missed turns: saving
  costs model calls. Its Stops queue them oldest first, up to 100 per Stop.
- A session Oort has never saved from (one that began while memory was off) queues only its newest
  20 turns at its first Stop.
- `oort import claude-code --since <age>` saves the older turns both leave, after an estimate and a
  question. It skips turns that are saved or queued already. `oort update` counts the missed turns
  and prints this command with the right age. The import does not work in Oort Cloud mode, so there
  the older turns stay in the transcripts. The estimate names each transcript it could not read, and
  why.
- Oort 0.11.0 and older kept no record of the turns a Stop left, so the import skips those.

You can go on working while an import runs. When a session's Stop hook runs meanwhile, the import
leaves that session's other turns to the hook, says how many, and nothing is saved twice. Run only
one import at a time: two at once can save the same turns twice.

The import stops before it saves anything when your hooks run Oort 0.11.0 or older, because turns of
an open session could then be lost, and names the command that updates them. It does the same when it
cannot read which version they run, for example from a hook command you wrote yourself.
`--estimate-only` still works. It looks at the hooks in your
user settings and at the Oort plugin, not at hooks in a project's own `.claude/settings.json`.

Claude Code deletes transcripts after 30 days unless you change its `cleanupPeriodDays`, so import
soon after a long outage.

## When Oort injects nothing

Recall abstains when nothing stored answers the prompt. The hook then injects nothing, and the
hook log line has `outcome: "abstained"`. `oort recall` prints "no relevant memories", and the MCP
`recall` tool returns no memories with a note that says so.

The relevance gate, under `recall` in `~/.oort/config.json`:

| Key | Default | Meaning |
| --- | --- | --- |
| `minRerankScore` | 0.35 | A reranked memory needs at least this Voyage rerank score (0 to 1). Calibrated on 2026-11-04 with real `rerank-3-lite` scores on the demo eval: answerable rows scored 0.767 or more, abstention rows 0.303 or less. The local reranker's scores are mapped onto the same scale (see "Reranker scores" in `docs/cli.md`). Rerun the calibration on your own store to tune it, see below. |
| `minCoverage` | 0.5 | Without a rerank score, a memory needs this share of the prompt's informative words (stopwords and question words do not count). Set from the bench eval fixture. |
| `minDenseScore` | 0.6 | Without a rerank score, a dense similarity this high also lets a memory through, for paraphrases. Provisional. |
| `skipRerankWhenConfident` | true | Skip the rerank call when the top result is clear: it is the lexical top, holds most of the prompt's words, the runner-up is clearly weaker, and it is near the top of the dense search too unless it holds every word. |

Set a threshold to 0 to switch that test off.

To calibrate the provisional thresholds with real scores:

```sh
VOYAGE_API_KEY="$(security find-generic-password -a "$USER" -s oort.voyage -w)" \
  pnpm --filter @oortmem/bench run calibrate
```

With a labelled eval file for your own store it also suggests `minDenseScore`:
`... run calibrate -- --store ~/.oort/oort.sqlite --eval my-eval.jsonl`.

## Hook latency

The `UserPromptSubmit` hook loads only the embed and rerank adapters, so it reads one key and
loads no decision or writer adapter. Full recall gets 1.5 s before the hook falls back to
lexical-only recall. Each hook log line records `wireMs` (config, store and keys) and the recall
stages (`embedMs`, `lexicalMs`, `denseMs`, `hydrateMs`, `fuseMs`, `rerankMs`), as numbers only, and
counts `embedSkipped` and `rerankSkipped` when recall saved a round trip.

`oort hook <event>` loads only the hook command and the wiring, not the rest of the CLI. The
`Stop` hook reads the transcript from where the previous `Stop` left off: it re-reads the last
pair it processed (to find its cursor) and whatever came after, so its cost per turn does not grow
with the session. Without that place (the first `Stop` of a session, or after an import), or when
the file was truncated or rewritten under it (counted as `offsetStale`), it reads the transcript
from the end back, until it has the turns it saves. A transcript can be of any size. After 2
seconds it saves the turns it has read and leaves the older ones to `oort import claude-code`. It
leaves out a single row of over 32 MB, such as one very long tool result; an import reads it. Its
log line counts `bytesRead`, `incremental` when it read from a saved offset, and `partial` when it
left turns unread. `SessionStart` makes two store queries (hot, then pinned), however
many memories there are.

`oort serve` removes most of what is left, the start-up each hook pays: with it running, `UserPromptSubmit` and `SessionStart` send their
input over a Unix socket to a process that has the store open and the adapters loaded, and fall
back to in-process whenever it does not answer (see `oort serve` in `docs/cli.md`). The hooks
start it themselves (`serve.autostart`, on by default): a hook that finds none answers in-process,
then starts one for the prompts that follow, and it exits after 30 minutes without a request.
It keeps the environment of the session that started it (your provider keys included) until it
exits, and serves every session with it: after changing a key or variable, run `oort serve stop`.
`{ "serve": { "autostart": false } }` in `~/.oort/config.json`, or `OORT_NO_AUTOSTART=1`, turns
that off. Measured with
`pnpm bench:serve` on 2026-11-05 (2,000 synthetic memories, lexical-only so no network, 40 runs, an
M1 Max under heavy load), from process start to stdout flushed:

| Hook | In-process p50 / p95 | With `oort serve` p50 / p95 | The daemon's part p50 / p95 |
| --- | --- | --- | --- |
| `UserPromptSubmit` | 114 / 216 ms | 33 / 53 ms | 5.8 / 11.9 ms |
| `SessionStart` | 105 / 185 ms | 30 / 46 ms | 2.4 / 5.0 ms |

Most of what remains is Node itself: a Node process reaches its first line of code about 21 ms
after it starts, so no hook process finishes in under about 25 ms. The daemon's part is one socket
request, connect to answer.

Most of a recall's time is two calls to Voyage: embedding the prompt and reranking the results.
Three settings under `recall` cut them:

| Key | Default | Meaning |
| --- | --- | --- |
| `lexicalFirst` | true | Run the lexical search first. When its top result holds every informative word of the prompt (at least two of them), is current, and the runner-up holds clearly fewer, the prompt is not embedded at all. In cloud mode the prompt hook sends this setting to Oort Cloud, which does the same. |
| `rerankBudgetMs` | 2000 | The longest wait for the reranker in `oort recall`, `oort mcp` and the SDK. Past it, recall uses the fused order, logs `rerank-timeout`, and the relevance gate falls back to word coverage and dense similarity. 0 waits as long as the reranker takes. |
| `promptRerankBudgetMs` | 400 | The same wait for the prompt hook, which runs before every prompt. It applies only when `promptMode` is `full`: `fast` and `lexical` skip the reranker. Before 0.7.3, `rerankBudgetMs` set this wait too: a value you set there no longer reaches the prompt hook. |
| `queryCacheTtlSec` | 600 | How long a prompt's embedding is reused. The cache is in memory and on disk under `~/.oort/cache/query-embed` (files are named by a SHA-256 hash; no prompt text is stored). 0 turns it off. |

Lexical first is conservative: it skips the embedding only when one memory clearly holds the
whole prompt. On the bench eval below (with the cloud's models, measured 2026-11-05) it answered 3
of the fixture's 23 questions without an embedding, and none of them once each question was framed
the way people type prompts ("can you check … before I deploy"). Where it answered, it ranked at
least as well as the embedding did: with `fast`, MRR@10 was 0.947 with it and 0.921 without it, and
recall@3 to @10 and abstention did not change.

From Europe a warm Voyage rerank took 200 to 300 ms when measured on 2026-11-04, so the 400 ms
default lets normal reranks finish and only cuts off slow outliers. Lower it (150 ms is the spec's
target) to trade rerank quality for latency, or set it to 0 to always wait.

`recall.promptMode` trades more of the prompt hook's recall for speed, locally and in Oort Cloud.
It applies to `UserPromptSubmit` only: `oort recall`, the MCP server and `SessionStart` always
recall in full. In cloud mode the hook asks the API to skip those stages; an Oort Cloud release
from before CON-101 ignores the request and recalls in full.

| `promptMode` | What the prompt hook does | Model calls per prompt |
| --- | --- | --- |
| `full` | Embeds the prompt and reranks the candidates, as above. | embed, rerank |
| `fast` (default) | Embeds the prompt; fusion and the relevance gate rank, with no reranker. | embed |
| `lexical` | Lexical search only: no query embedding and no reranker. | none |

In every mode, a prompt that asks about two things ("which did I buy first, the desk or the
chair?") is also searched part by part, by rules in code, and each part's best match is placed
near the top of the block: see [Questions about two things](cli.md#questions-about-two-things).
A prompt that gathers many things ("how many charity events did I go to?") gives each session at
most two places before other sessions get theirs: see
[Questions that gather many things](cli.md#questions-that-gather-many-things).

Memory links are followed only in `full` mode. There the hook brings in the other end of a link
you confirmed with `oort link`, when the reranker scores it and the memory it was reached from at
or above `minRerankScore`, and its line in the block is labelled `linked`
(`- [semantic, 2d ago, linked] ...`). In `fast` and `lexical` mode the hook follows no link of any
kind, whatever `recall.links` says. See
[Following links at recall](cli.md#following-links-at-recall) for the rules and settings.

On the bench eval (`pnpm eval --demo`'s 1,500-memory store and 23-row fixture, before CON-146 added
6 multi-hop rows; with the cloud's own models: voyage-3.5-lite embeddings and rerank-3-lite,
measured 2026-11-05), recall@3, @5 and
@10 were 1.000 in all three modes. MRR@10 was 1.000 for `full` and `lexical` and 0.947 for `fast`
(one multi-session question ranked its answer second). The abstention rows returned something for
4 of 4 questions with `full`, 1 of 4 with `fast` and none with `lexical`. The fixture's questions
share words with their answers, which favours lexical search: a prompt that says the same thing in
other words finds its memory only through the embedding, so `lexical` misses it. That is why
`lexical` is not the default.

`fast` is the default since 0.5.3. Measured live in cloud mode from Europe on 2026-11-05 with
`oort serve` running and a kept-open connection, a new prompt took about 710 ms with `full`,
465 ms with `fast` and 220 ms with `lexical`. The reranker alone was about 275 ms and the query
embedding about 267 ms, and the floor for any cloud request (network, Worker, D1) was about 180 ms.
`fast` keeps recall by meaning, cuts about a third of the wait, and in the eval above injected
fewer unrelated memories than `full`. Set `"recall": { "promptMode": "full" }` in
`~/.oort/config.json` for the reranked order, or `"lexical"` when speed matters most. `oort recall`,
the MCP `recall` tool and `SessionStart` always recall in full.

### Cloud mode

In cloud mode the prompt hook's recall is one HTTPS request to Oort Cloud. Measured live from
Europe on 2026-11-05 (prompts 15 s apart, `OORT_HOOK_TIMING=1`), most of it was the API's two
model calls (Voyage embed about 270 ms and rerank about 270 ms, both in the US), its own checks
before the recall (about 300 ms of database round trips, the account object's hop and the usage
reservation), and opening the connection (about 100 to 250 ms of DNS, TCP and TLS) whenever the
previous one had closed. `oort serve` now keeps that connection open (see `docs/cli.md`). A prompt
longer than the API's 2 KB recall limit is sent as its start and its end, so it still recalls
instead of being refused.

## Consolidation

With hooks alone nothing would ever call `oort consolidate`, so the drain that `Stop` starts runs it
when it is due: a day after the last complete run, or once the drain has saved 200 turns since. It
runs after the drain's own work, over every project and your global memories (each ranked on its
own), in every node Claude Code writes: your Planet and Claude Code's Star, or only the Star when
Claude Code keeps one. Expired and superseded memories reach cold storage there.

- The drain is detached, so a `Stop` never waits for it. A `Stop` with nothing new to queue starts
  the drain anyway when consolidation is due; checking costs one small file read.
- `~/.oort/consolidate.lock` keeps two drains from consolidating at once; a lock older than five
  minutes is from a crashed drain and is broken.
- A run gets 2 s. It evicts 50 memories per store transaction, so a prompt hook never waits long
  for the store. A run cut short keeps what it wrote, and a drain a minute or more later resumes
  it. A run that fails is retried an hour later.
- Every write is atomic and checked against the record it was computed from, so a crash mid-run
  leaves a consistent store and the next run finishes the job.
- Hooks never migrate the store; with a migration pending the drain does nothing.
- In cloud mode the drain does not consolidate: Oort Cloud does that itself.

`~/.oort/consolidate.json` records the last run (times and counts only). `oort doctor` shows when it
last ran and when it is next due, `oort stats` shows when the store was last consolidated, and the
hook log has one `consolidate` line per run (`ok`, `partial`, `locked` or `error`). A manual
`oort consolidate` counts as that day's run.

## Phase 1 baseline (dogfood, 2026-11-04)

First real run, on an Apple Silicon laptop under heavy load (load average 50 to
150 from other work running at the same time). Keys from the Keychain.

| Measure | Value |
| --- | --- |
| `oort import claude-code --since 14d` | 2 sessions with a resolvable project, 246 observations, 7 sessions skipped (project gone) |
| Import estimate vs reality | ~169k writer tokens estimated; well under $0.10 on Haiku 5.5 |
| Memories written | 48 in one project (8 hot, 40 warm); 15 current, 33 superseded |
| Gate outcome mix (last run) | skipped 21, added 7, updated 10, superseded 6, reinforced 1, unwritable 7 |
| Unwritable | 7 of 52 (13%): writer `text` over 600 chars twice in a row (an exchange holding several facts) |
| `UserPromptSubmit` hook recall | p50 598 ms, max 1,133 ms over 5 prompts (Voyage embed + rerank round trips; empty scope) |
| `oort recall` from the shell | about 1.1 s wall clock including Node start-up |

Fixed during the run: an import stopped a whole session on a deterministic
writer failure and printed no reason (now skipped and reported as
`unwritable`, with the error class and fields); a stub over 200 chars failed
the observation (now cut at a word boundary up to 600 chars).

Open findings:
- The hook's recall latency (~0.6 s) is above the design's 300 ms budget;
  most of it is two network calls. Addressed by CON-57 (see Hook latency);
  re-measure on the next dogfood run.
- 13% unwritable: the writer should be able to return more than one memory
  per observation instead of overflowing one. Addressed by CON-56 (below);
  the share after the change needs a re-run of the import.
- The superseded share (69%) is high; check that status updates are not
  superseding unrelated facts. Addressed by CON-56 (below); re-measure with the
  same re-run.

## Whose words count (CON-236, CON-237)

Claude also replies when you said nothing: a subagent sends its report, or a background task ends.
Each such reply is a turn of its own, with your side of it empty. It is not added to the turn before
it. Skill texts, compaction summaries and other rows that Claude Code adds by itself do not start or
split a turn.

The same goes for every message that Claude Code marks as sent by somebody else than `human`: `peer`
(another agent or session), `channel`, `task-notification` (also a scheduled prompt), `coordinator`,
`observer`, `auto-continuation` and the like. So a message that you send yourself through a channel,
such as Telegram, is not counted as yours. A message without a sender, or with the sender
`unclassified`, is.

Your side of a turn holds what you said in it, in the order you said it:

- What you typed. After a slash command that is its name and the text after it, such as
  `/ship merge PR 12 into main now`.
- What you typed while Claude was still working, when it reached Claude in that turn.
- What you answered when Claude asked with its question tool (`AskUserQuestion`), by choosing or in
  your own words.

A slash command alone, one that only changes Claude Code itself (such as `/add-dir` or `/model`) and
`!` commands add nothing. The text of a skill or a command is never yours. Nor is what a tool other
than the question tool returns, also when it says that you approved something.

A message that you type while Claude works stays in the turn that it reaches. That turn is saved with
all of Claude's reply, also the part from before your message: which part that is, the writer is not
told. When you interrupt Claude before it goes on, the message is saved with the one you send next.
A message that nothing has answered yet is not saved, and is read again at the next reply.

Such a message, and the text after a slash command, count only when Claude Code records that a person
typed them. It uses the same records for what other agents and background tasks send, and Claude can
call a command itself. A version of Claude Code that does not record it loses them: say it in a
message of its own when it should be remembered.

Oort reads an answer from the data that Claude Code keeps beside the tool's result, as its published
types describe it, never from the text. Your answer comes first, then the question, marked as
Claude's. The question loses its quote marks, and so does a choice that you pick. A question has no
answer from you when that data says that it was skipped or closed, that it timed out, or that a rule
or a hook decided, and also when it does not say who decided. Claude Code versions that do not record
that lose the answers you give through the question tool, and the question can be saved as open: say
it in a message when it should be remembered. One answer can count as yours that is not: a program
that runs Claude Code through the Agent SDK can answer in your place without saying so.

The writer is told what follows from that:

- Only your side of the turn can be saved as your request, decision, approval or preference. When it
  is empty, the prompt says so, and a memory typed `preference` is saved as `semantic`.
- A question, plan or suggestion of the assistant is saved as the assistant's, if at all.
- A question you have not answered can be saved as open, with its date. Your answer, also in a later
  turn, is saved as your decision.

The writer does not see what is already saved. Whether your answer replaces the open question is up
to the decision model, as with any other memory.

The writer and the decision model can be wrong, and so can a memory. `oort inspect` lists what is
saved, and `oort forget <id>` deletes a memory.

Two of your decisions are not seen: approving or rejecting a plan in plan mode, and answering a
permission prompt. Claude Code's record of them does not always tell a person's answer from a rule's
or a host program's, so Oort leaves them out. Say it in a message when it should be remembered.

Oort 0.12.0 and older added the reply to a subagent's report to the turn before it, and did not tell
the writer that your side was empty. They also left out what you typed while Claude worked and after a
slash command. Updating in the middle of a session saves no turn twice. Turns and memories that are
already saved do not change. Claude Code versions that do not record who sent a
report leave Oort no way to see it: its reply is then still added to the turn before.

## One turn, several memories (CON-56)

The writer splits a turn into 1 to `writer.maxMemoriesPerObservation` memories
(default 5), one fact each, each under the old limits (text up to 600
characters). A turn with one long fact is split rather than skipped. A turn is
`unwritable` only when the writer's answer fails twice, now with the split.

Each memory is then handled on its own:

1. One embed call covers every memory of the turn. Each memory stores the
   embedding of its own text, not the whole turn's.
2. Related memories are looked up per memory, all before anything from the
   turn is stored, so two facts from one turn never replace each other.
   They are the five nearest current ones. A nearer one that has ended leads to
   the current memory that replaced it, which is looked at too (up to seven in
   all), so a fact that has changed many times is normally still found.
3. The decision model (Jev or Drex) judges each memory against its own related
   memories. This is one call for the whole turn (`reconcileMany`), split only if
   the request would pass 48 KB or the 32 questions the relay takes.
4. A memory whose related memories are all unrelated is added as new. A prior
   memory is ended by at most one memory of the turn.

Calls per stored turn: one gate call, one writer call (two on a retry), one
embed call with up to 5 inputs, and one reconcile call. Before, it was the
same, with one embed input. Through Oort Pro, embed inputs count toward the
monthly embed allowance, so a split turn uses up to 5.

`oort import` counts each memory: its summary and the eval file show one entry
per memory, not per turn. `oort observe` lists them under `memories`.

## Facts that change over time (CON-34, CON-49)

The decision model answers one question per related memory, as before, now with six choices: unrelated,
reinforce, refine (same fact, more detail), supersede (the situation changed), correct (the old
fact was never right) and add. The call count does not change: one reconcile call per turn
(`reconcileMany` on the split path), and the gate gains one question (`volatile`).

| The model's choice | What happens to the old memory | Outcome |
| --- | --- | --- |
| refine | Rewritten in place; its earlier text is kept in its decisions (`refine` / `previous-text`). | `updated` |
| supersede | Closed at the new fact's start, or at its own end when that comes first: `validTo` and `endReason: superseded`. A fact that starts later ("starting next week") leaves the old one current until then; a plan that is moved before it has begun is replaced at once. | `superseded` |
| correct | Retracted: `expiredAt` (now) and `endReason: corrected`. The correction takes its valid interval. | `corrected` |

A turn can still arrive late (an import, a save tried again, a queued drain). A memory keeps the
text of the newest turn, by when each turn was said:

- An older turn that changed the fact is kept as history, in front of the newer one. It is written
  without the newer one. When older turns are saved in the order they were said, as an import does,
  each version ends where the next one starts.
- An older turn that refines or corrects the memory leaves it as it is. What the turn said goes in
  the memory's decisions (`late-text`, under `refine` or `correct`): the last 8, with
  `late-dropped` counting the rest. The outcome is `skipped`, with the reason `late`. If other
  writes keep changing the memory meanwhile, the save fails: the hooks' queue tries the turn up to three times, and
  an import tries it again each time you run it.

Saving a turn takes seconds, and a memory can change in that time: you forget it, or another session
saves a turn about it. Oort reads the memory again before it writes, and writes only if it still says
what the decision was made on (an Oort Cloud does so once it runs a version that has this):

- If it changed, nothing is written and that one fact is decided again, once, from the memories as
  they are now (`write` / `changed-meanwhile` in the decisions: `decided-again`). So a forgotten
  memory stays forgotten, and a newer turn's text stays current. The other facts of the turn are not
  asked about again.
- If it changes a second time, the fact becomes a memory of its own (`add-instead`), so what you said
  is kept. It can then be current beside the memory it was about.
- What you said in the turn itself is a new statement and is saved, on its own, even when it repeats
  a value you forgot while it was being saved. Forget the new memory too if you do not want it.
- When Oort had already decided that the turn only repeats the memory you then forgot, the turn is
  not saved, and neither is an older turn that would only have refined or corrected it. The outcome
  is `skipped`, with the reason `forgotten`.

When the text was said is a decision too (`temporal` / `said-at`), except where the memory's start
already says it. It is never later than the save, so a clock that runs ahead does not hold back the
turns after it. Turns said at the same time apply in the order they are saved, and a turn with no
usable time counts as said when it is saved. A memory from an earlier version of Oort has no such
decision. If it was refined or corrected, its text stated its dates, a forget rewrote it, or it was
imported without its decisions, its last change stands in. A turn said before that change is then
kept in the decisions and not applied.

Dates are resolved in code, never by the writer model. "Until Friday", "starting next week" and
"since last Monday" in a written fact set its `validFrom` and `validTo`, read against the turn's
own time (see [Time](cli.md#time-recall-modes) for each cue). When the turn says "yesterday" and
the writer's day is one or two off, it is fixed; a date the user stated is never rewritten. Both
are logged as `temporal` / `writer-date`.

A new fact that states both a start that lies ahead and an end ("I am on vacation from December 20
until January 5") is current from when it is said, so a question about it is answered before then.
Its `validFrom` is the turn's time, its end stays, and the start it states is kept in its text and
in its decisions (`temporal` / `interval`). A fact that states only a start ("starting 1 April")
waits for it, and so does one that supersedes another. A refine never moves the start of a current
memory to a later day, and a correction only to one that has passed.

A refine rewrites the memory in place, records the refining turn, and appends only that turn's own
decisions. A cold memory that is refined moves back to warm.

The prompt hook reads the time mode from the prompt (see [Time](cli.md#time-recall-modes)): "what
port did we use in March" gets what was true then, a question about an event then ("where did I
go hiking in March") ranks memories by when what they tell of happened, and a history question ("how has the build
changed?") gets every version, oldest first. An ordinary instruction that mentions a change ("fix
the test, the config changed") stays current. In the injected block a version that is no longer current shows its interval instead
of its age:

```text
<oort-memory>
- [semantic, 2026-03-01 to 2026-05-01] auth-service listens on port 3000 in local development.
- [semantic, 3mo ago] auth-service listens on port 8080 in local development.
- [episodic, 2mo ago] Release 1.3 is blocked on the auth migration. (may be outdated; last confirmed 2mo ago)
</oort-memory>
```

The last line is a volatile fact (a status, a current version, an owner) that nobody confirmed
within `recall.staleAfterDays` (default 30). `oort revalidate` lists them; confirming one in a
session clears the note.

A memory you reported wrong or out of date with `oort feedback` keeps its place and carries your
note until you resolve it (see [Recall feedback](cli.md#recall-feedback-oort-feedback)):

```text
- [semantic, 3mo ago] auth-service listens on port 3000 in local development. (contested: wrong, note: "It is 8080 now.")
```

When Claude passes on what you said through the MCP `feedback` tool, nothing changes until you
run `oort feedback confirm <id>`.

A memory that states when what it tells of happened says so in its label, resolved against the
day it was said, so the model need not work out "last weekend" itself:

```text
- [episodic, 3d ago, happened 2026-11-07 to 2026-11-08] Went hiking at Mount Tam with Sam last weekend.
```
