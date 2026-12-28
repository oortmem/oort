# Decision eval

Oort asks a decision model what to do with every turn: whether to store it, and for each new fact,
whether it confirms, rewrites or ends a memory that is already there. A wrong answer can end or
overwrite a memory that is still true. This eval measures how often that happens, and whether one
model may replace another.

| File         | What it holds                                                                        |
| ------------ | ------------------------------------------------------------------------------------ |
| `rows.jsonl` | 466 synthetic rows: 64 turns, 394 facts beside 1 to 5 memories, 8 facts on their own |
| `LABELS.md`  | The rule every label follows                                                         |
| `results/`   | Saved answers of the models that were asked                                          |

Results so far are in `../../baselines/2026-12-28-decisions-jev.md`.

## Run it

```sh
pnpm eval decisions run --decider jev --runs 3 --out jev.jsonl   # asks TypeSafe; about 1.5 US cents a run
pnpm eval decisions report jev.jsonl                             # the tables again, from the file
pnpm eval decisions compare packages/bench/eval/decisions/results/jev-1.14.0.jsonl other.jsonl
```

The key comes from `TYPESAFE_API_KEY` or, on macOS, from the Keychain item the CLI uses. A saved
file holds answers, not scores. A corrected label therefore rescores it, and a changed question
makes it unusable, which `report` and `compare` check.

To add a model, give it an entry in `packages/bench/src/deciders.ts`: a `DecisionController` that
sends its requests through the `fetch` it is given, which is where the eval reads the answering
model and the input tokens. Name the new package in the bench entry of `scripts/check-seams.mjs`.
Use `--per-minute` for a vendor that limits calls; a run of 466 calls at 120 a minute takes about 4
minutes.

Run it on an idle machine to get latency. Wall times taken while the load average is above the
number of cores are dropped, and the report says so.

## What is scored

The unit is one fact with the memories beside it, and the score is on what `observe` would do with
the answers, not on each answer: of the answers that are not `NOOP`, the most probable one is
applied. A test runs `observe` itself against the scoring.

| Metric          | A row counts as wrong when                                                              | Rows |
| --------------- | --------------------------------------------------------------------------------------- | ---- |
| `wrongRewrite`  | a memory that is still true is ended or overwritten                                     | 277  |
| `wrongEnd`      | the part of those where it is ended                                                     | 277  |
| `missedRewrite` | a memory that is outdated, wrong or restated in full with more detail is left as it was | 141  |
| `lostFact`      | a new fact is dropped as a repeat                                                       | 316  |
| `wrongStore`    | a turn is stored that should not be, or skipped                                         | 64   |

`type`, `volatile` and `novel` are reported too. None of the three changes what is stored today
when the writer splits a turn into facts, so they decide nothing below.

`wrongRewrite` counts every overwritten memory that should have been left alone, also when the fact
says exactly the same and nothing is lost. `wrongEnd` has no such harmless cases.

The rows are hard on purpose and balanced by kind of mistake, so the rates are for comparing models.
They are not the rate at which a real store loses memories.

## When a model may replace another

Fixed on 2026-12-28, before any decision model was asked this set. The `wrongEnd` check was added the same
day, after Jev's first answers and before any other model was asked: without it, a model could trade
harmless overwrites for ended memories and pass.

B may replace A when, with 95% confidence (one-sided, paired by row), B is worse by less than:

| Metric          | Margin    | Why                                                                                                                                                               |
| --------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wrongEnd`      | 3 points  | The worst mistake: something true is no longer recalled.                                                                                                          |
| `wrongRewrite`  | 3 points  | The user loses something true and is not told. 277 rows cannot show much less than this.                                                                          |
| `missedRewrite` | 10 points | The old and the new fact are both stored, so recall can still find the new one. It also stops a model that never rewrites, which would pass the two checks above. |
| `wrongStore`    | 10 points | A skipped turn is lost and a needless one is noise. 64 rows cannot show less.                                                                                     |

`compare` prints one of three verdicts: B may replace A, B may not (it is worse with the same
confidence on one of the four), or not shown. "Not shown" means keep A. A better score elsewhere
does not make up for a failed check.

Each row's answers are first put together over the runs of a file: a row counts as wrong when it was
wrong in at least half of them. More runs make a row steadier. They do not add rows.

## How small a difference it can see

A paired comparison looks only at the rows where the two models differ. Six rows, all in one
direction, are the fewest that fall below p = 0.05 (two-sided exact sign test: 5 give 0.0625, 6 give
0.031).

| Rows                                    | Smallest gap that can be significant | True gap found 4 times in 5 |
| --------------------------------------- | ------------------------------------ | --------------------------- |
| 277 that can lose a true memory         | 2.2 points                           | 2.9 points                  |
| 141 that must change one                | 4.3 points                           | 5.6 points                  |
| 24, the keep rows this set started from | 25 points                            | 31 points                   |

The verdict is stricter than that. Against Jev's baseline, a model that ends 4 more true memories and
saves none is already refused. A model that is exactly as good but goes wrong on other rows often
comes out as "not shown", because chance alone could then hide a worse one. Simulated for one 3-point
check:

| Rows on which two equally good models differ | It passes |
| -------------------------------------------- | --------- |
| 6                                            | 9 in 10   |
| 10                                           | 3 in 4    |
| 18                                           | 6 in 10   |
| 30                                           | 4 in 10   |

"Not shown" is then a reason to add rows, not runs: with 18 in 277 rows differing, it takes about 500
rows that can lose a memory to pass 4 times in 5.

A model that makes no such mistake on 277 rows may still make one in up to 1.4% of cases like these
(95% interval).

The 277 rows are not fully independent. They use 189 different memories, some of them in several
rows, and one author wrote them all. The intervals treat them as independent and so are somewhat
too narrow.

## Where the labels come from

One author wrote the rows and labels. Two other language models then labelled the 458 gate and
reconcile rows from the rule alone, without the labels or the groups. (One of them had advice from a
third model on its first 80.) On whether each memory stays or
goes they agreed with the labels on 548 and on 549 of 549 memories, and on all 64 turns. That
shows the rule decides these rows. It does not show that the rule is right, and no person has checked
every label.

Between `NOOP` and `ADD` they often differed, which the rule expects: the two do the same thing.

## What is missing

- Memories that are only partly outdated ("the team is Ines, Rafael and Tom" when Tom leaves). The
  rule ends the whole memory, but reasonable people would not agree, so there are none.
- The calls that judge recall (`judge`, `sufficient`).
- Several facts in one request. The write path sends a turn's facts together, and this eval sends one
  at a time, so an error in one fact cannot hide in another.
- Languages, one by one. 32 of the 277 rows that can lose a memory are partly or wholly in another
  language than English, so a gap there has to reach 19 points to show.
- Real conversations. The text is short, tidy and invented.

## Changes to the rows

The set started from 96 rows on which a local model had been measured earlier; Jev had not been asked
them. Corrected on 2026-12-28 by the rule, before any decision model was asked this set:

| Row                                     | Was                                                                                | Now                                                         |
| --------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Release date in a turn                  | "Friday 14 November"                                                               | 13 November, which is the Friday in 2026                    |
| pnpm in CI, `REFINE`                    | The fact narrowed the memory to CI, so replacing it lost the rest                  | The fact repeats the whole memory and adds the install flag |
| Playwright browsers, `REFINE`           | Could be read as a change of browsers                                              | Only adds how the tests are split                           |
| Redis port beside Postgres port, `NOOP` | Shares a subject                                                                   | `ADD`; the effect is the same                               |
| Every memory's type                     | Always `semantic`                                                                  | The type it would have been stored with                     |
| `r161`, OpenAPI descriptions            | "no longer need a hand-written description": the one row a blind labeller disputed | Not needed any more at all                                  |
| `r353`, pnpm to Bun                     | "prefers pnpm over npm" can still be true for a Bun user                           | The user uses pnpm in every project                         |
| `r389`, invoice day                     | In effect "since November", asked on 5 November                                    | Since October                                               |

The three rows with an id were reworded after the blind labelling, so their new wording was not
labelled a second time.
