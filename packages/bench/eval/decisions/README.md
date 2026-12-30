# Decision eval

Oort asks a decision model what to do with every turn: whether to store it, and for each new fact,
whether it confirms, rewrites or ends a memory that is already there. A wrong answer can end or
overwrite a memory that is still true. This eval measures how often that happens, and whether one
model may replace another.

| File                | What it holds                                                                        |
| ------------------- | ------------------------------------------------------------------------------------ |
| `rows.jsonl`        | 466 synthetic rows: 64 turns, 394 facts beside 1 to 5 memories, 8 facts on their own |
| `gate-tuning.jsonl` | 174 more turns, to choose a gate threshold on                                        |
| `gate-test.jsonl`   | 374 more turns, to judge that threshold on                                           |
| `LABELS.md`         | The rule every label follows                                                         |
| `results/`          | Saved answers of the models that were asked                                          |

Results so far are in `../../baselines/2026-12-28-decisions-jev.md` and
`../../baselines/2026-12-28-decisions-drex.md`.

## Run it

```sh
pnpm eval decisions run --decider jev --runs 3 --out jev.jsonl   # asks TypeSafe; about 1.5 US cents a run
pnpm eval decisions report jev.jsonl                             # the tables again, from the file
pnpm eval decisions compare packages/bench/eval/decisions/results/jev-1.14.0.jsonl other.jsonl
```

The key comes from `TYPESAFE_API_KEY` (Jev) or `NACE_API_KEY` (Drex) or, on macOS, from the Keychain
item the CLI uses. A saved file holds answers, not scores, so a corrected label in `rows.jsonl`
rescores it. The two gate files are frozen instead ([why](#choosing-a-gate-threshold)).
`report` and `compare` refuse a file when a question has changed since, or when a row is missing,
repeated or unknown in any run.

A gate threshold has its own commands ([the rule](#choosing-a-gate-threshold)). Here Jev is A, the
model in use, and Drex is B, the candidate:

```sh
pnpm eval decisions run --decider drex --set gate-tuning --out b-tuning.jsonl   # 174 rows, three times
pnpm eval decisions thresholds b-tuning.jsonl   # the errors at every threshold, the one to use, the file's hash
pnpm eval decisions run --decider drex --set gate-test --out b-test.jsonl       # 374 rows, three times
pnpm eval decisions run --decider jev --model jev-latest --set gate-test --out a-test.jsonl   # as production asks
pnpm eval decisions gate a-test.jsonl b-test.jsonl --tuned-on b-tuning.jsonl    # may B replace A?
pnpm eval decisions gate b-test.jsonl --at 0.35   # one file at any threshold, by kind and language; no verdict
```

Each `run` makes one call a row in each of its three runs and one more before the first: 523 calls
for the tuning set and 1,123 for the test set, plus retries. The saved answers hold the probability as
the model gave it, so another threshold needs no new calls. `thresholds` reads only answers to the
tuning set and `gate` only answers to the test set. When B is the same model as A at another
threshold, give its test file twice. Name a fixed model for B with `--model`: when an alias comes to
mean another model between B's two files, `gate` refuses them. A is asked by the alias, as production
asks. With a gate set, `run` refuses an `--out` file that exists.

To add a model, give it an entry in `packages/bench/src/deciders.ts`: a `DecisionController` that
sends its requests through the `fetch` it is given, which is where the eval reads the answering
model and the input tokens. Name the new package in the bench entry of `scripts/check-seams.mjs`.

Use `--per-minute` for a vendor that limits calls. Calls then start at least that far apart, and so
do the retries of a client that makes them through the same `fetch`, as the TypeSafe SDK does. A
retry waits for its turn inside the client's own timeout, so `--concurrency` is lowered to one call
per 20 a minute, which keeps that wait under 3 s. Below 20 a minute it can be longer, and below
about 6 it can use up a 10 s timeout. A run of 466 calls at 120 a minute takes about 4 minutes.

Run it on an idle machine to get latency. Wall times taken while the load average is above the
number of cores are dropped, and the report says so.

## What is scored

The unit is one fact with the memories beside it, and the score is on what `observe` would do with
the answers, not on each answer. One answer is applied: the most probable one that confirms,
rewrites or ends a memory, when its probability is 0.8 or more, and otherwise the most probable one
that is not `NOOP`. A rewrite also takes on an end date the fact states, so "CI ran on Node 20
until April 2026" ends the memory it overwrites. Tests run `observe` itself against the scoring.

| Check           | A row counts as wrong when                                                              | Rows |
| --------------- | --------------------------------------------------------------------------------------- | ---- |
| `wrongEnd`      | a memory that is still true is ended                                                    | 277  |
| `lostMemory`    | it is ended, or overwritten by a fact that does not say everything it said              | 277  |
| `wrongRewrite`  | it is ended or overwritten at all, also when nothing is lost                            | 277  |
| `missedRewrite` | a memory that is outdated, wrong or restated in full with more detail is left as it was | 141  |
| `lostFact`      | a new fact is dropped as a repeat                                                       | 316  |
| `wrongStore`    | a turn is stored that should not be, or skipped                                         | 64   |

A call that failed is a wrong answer on every check of its row, so failing never scores better than
answering. A file with more than 1% failed calls is not saved.

`type`, `volatile` and `novel` are reported too. None of the three changes what is stored today
when the writer splits a turn into facts, so they decide nothing below.

The rows are hard on purpose and balanced by kind of mistake, so the rates are for comparing models.
They are not the rate at which a real store loses memories.

## When a model may replace another

B may replace A when, with 95% confidence (one-sided, paired by row), B is worse by less than:

| Check           | Margin    | Why                                                                                                                                                                                                       |
| --------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wrongEnd`      | 3 points  | The worst mistake: something true is no longer recalled. 277 rows cannot show much less than 3 points.                                                                                                    |
| `lostMemory`    | 3 points  | The user loses something true and is not told.                                                                                                                                                            |
| `wrongRewrite`  | 3 points  | The user's own wording is replaced, even where the meaning survives.                                                                                                                                      |
| `missedRewrite` | 10 points | The new fact is stored beside the old one, so recall can still find it. When it is dropped instead, `lostFact` counts it. This check stops a model that never rewrites, which would pass the three above. |
| `lostFact`      | 3 points  | The user said something new and it is nowhere.                                                                                                                                                            |
| `wrongStore`    | 10 points | A skipped turn is lost and a needless one is noise. 64 rows cannot show less.                                                                                                                             |

`compare` prints one of three verdicts: B may replace A, B may not (it is worse with the same
confidence on a check it does not pass), or not shown. "Not shown" means keep A. A better score
elsewhere does not make up for a failed check. A baseline with a failed call is refused, because its
wrong answers would lower the bar.

Each row's answers are first put together over the runs of a file: a row counts as wrong when it was
wrong in at least half of them. More runs make a row steadier. They do not add rows.

**When each check was fixed.** All on 2026-12-28, and not all in advance:

| Fixed                                                            | What                                                                                                             |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Before any decision model was asked this set                     | `wrongRewrite`, `missedRewrite`, `wrongStore` and their margins                                                  |
| After the first answers of `jev-1.14.0`, before any other model  | `wrongEnd`                                                                                                       |
| After both Jev versions had answered, from an independent review | `lostMemory`, `lostFact`, failed calls as wrong answers, and scoring a rewrite with an end in the past as an end |

For the two Jev versions, the last group was therefore chosen with their answers known. The added
checks and the rule for failed calls can only turn a pass into a refusal. Scoring a past end as an
end can go either way; here it cost `jev-1.16.0` one row and `jev-1.14.0` none. `jev-1.16.0` passes
against `jev-1.14.0` under the four checks as they were and under the six. No other model had been
asked.

**Same instructions, or not.** A saved file carries a hash of the wording the client asks with.
`compare` says so when two files differ in it, and goes on: another vendor may need other wording,
and the result is then about the model together with its wording.

**Tuning spends the rows.** Once instructions or a threshold have been adjusted by looking at
answers to these rows, the rows no longer measure that model fairly. A tuned model needs new rows,
labelled by the same rule before it is asked.

## Choosing a gate threshold

The gate gives a probability that a turn is worth storing, and core stores the turn when it is at
least 0.5 (`GATE_THRESHOLD` in `packages/core/src/observe.ts`), or at least the threshold the model's
adapter gives (`GateDecision.storeAt`; for Drex 0.07). Another model may need another threshold. It is chosen on one set of turns and judged on another, both labelled by the rule in
`LABELS.md`.

**What an error costs.** A skipped turn is lost for good. A needless one is noise that recall can
still rank below the rest. When a threshold is chosen, a skipped turn therefore counts as three
needless ones. The ratio follows the margins above: 3 points for a new fact that is lost, 10 points
for a turn stored or skipped wrongly.

**Three runs.** Every file used here holds exactly three runs: B's answers to the tuning set, B's to
the test set and A's to the test set. `run`, `thresholds` and `gate` refuse any other number.

**How the threshold is chosen**, from saved answers to `gate-tuning.jsonl`:

1. Every threshold from 0.01 to 0.99 in steps of 0.01 is tried. A turn is stored when its
   probability is at least the threshold. As everywhere here, a row counts as wrong when it is wrong
   in at least half of its runs, so in two of the three, and a failed call is wrong at every
   threshold.
2. The cost of a threshold is 3 x the turns it skips that are worth storing, plus the turns it stores
   that are not.
3. Neighbouring thresholds that make the same errors are one stretch. The stretch with the lowest
   cost wins; of several, the widest; of those, the lowest. The threshold is its middle, rounded down
   to a hundredth. The middle leaves the most room on both sides for turns that are not in the set.

`thresholds` does this and prints every stretch, so nothing is left to judgement. It also prints the
sha256 of the file.

**The verdict**, from saved answers to `gate-test.jsonl`. A is the model in use, today Jev, read at
0.5, the threshold core uses for it. B is the candidate; it may be the same model. `gate` takes B's answers
to the tuning set too and works out B's threshold from them, so none can be given by hand. It refuses
when B's two files name different models or different instructions, or when B was asked the test set
before its tuning run had ended. B may replace A as the gate when,
with 95% confidence (one-sided, paired by row, the same interval as above), B is worse by less than:

| Check                              | Margin    | Measured on                      | Why                                                                                                                                         |
| ---------------------------------- | --------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| skipped a turn worth storing       | 5 points  | the turns that should be stored  | The turn is lost, as with `lostFact`. This margin is wider than the 3 points there only because of the number of rows: 192 here, 316 there. |
| stored a turn that is not worth it | 10 points | the turns that should be skipped | It is noise. `wrongStore` allows 10 points, and this verdict should not be looser.                                                          |

Both must pass. `gate` prints one of the same three verdicts as `compare`, and "not shown" means keep
A. This verdict is about the gate alone. The rule above still decides the rest, unchanged; its
`wrongStore` is scored at 0.5, so for a model that runs at another threshold, such as Drex, this
verdict is the one that says how its gate does.

**Which model A is.** Production asks for `jev-latest`, so A is asked for by that name, and `gate`
refuses a file of A's that asked for anything but its decider's default model. The file records which
version answered, and the verdict holds for that version only. When the alias moves on, A is asked
again.

**Each set is asked once for each candidate.**

- The first complete file of each set counts. `run` saves nothing when it stops early or when more
  than 1% of its calls fail, and may then be started again. A saved file is not replaced by asking
  again. Only A is asked again, when its alias has moved on or when a call in its file failed, which
  `gate` refuses.
- The threshold and the hash of the tuning file are committed before the test set is asked. `gate`
  prints the hash, the answering model and the start time of all three files, so that anyone can see
  they are the same ones.
- After its answers to the test set have been seen, a candidate gets no other threshold and no other
  wording, and no row is dropped or relabelled because of what a model said. A candidate that is
  changed afterwards needs new rows.
- After "not shown", turns that are added form a new set, which is asked and judged alone. Adding them
  to this one would mean asking until the answer suits.

**The labels are frozen.** From the first question on, neither gate file changes, and a test pins the
sha256 of both. A label that turns out to break `LABELS.md` is listed at the end of this page, and
its effect is shown beside the verdict. The verdict is still the one from the frozen files.

**When this rule was fixed.** It was first committed before the rows of either set were written. An
independent review then changed it on 2026-12-29. By then 435 of the rows existed, and no decision
model had been asked any of them. The margin for needless turns went from 15 points to 10, the number
of runs was fixed at three, and `gate` got B's threshold from the tuning file instead of by hand. The
first and the last point of the list above were added, and the hash in the second. A second review on
the same day added which model A is, the frozen labels, and the check that B's threshold came first.
All 548 rows existed then, and still no decision model had been asked any of them.

**The rows.** Both sets are one pool of turns, split by `splitGate` in `decide-gate.ts` with the seed
20261229: within each kind, label, and English or not, every third row in a drawn order went to the
tuning set. A third of the rows are not in English: Swedish, German and Spanish, then Japanese, and a
few each in fourteen other languages. A test splits both files together again and expects the same two
files.

| Kind           | Label | Tuning | Test | What the turn is                                             |
| -------------- | ----- | ------ | ---- | ------------------------------------------------------------ |
| `fact`         | store | 12     | 24   | the user says how something is                               |
| `preference`   | store | 11     | 24   | how the user wants work done from now on                     |
| `decision`     | store | 11     | 24   | something settled, with the reason                           |
| `procedure`    | store | 11     | 24   | how something is done here, told or answered                 |
| `answer`       | store | 11     | 24   | a question whose answer holds a fact about their system      |
| `dated`        | store | 11     | 24   | a deadline, an owner, a version or a status                  |
| `correction`   | store | 11     | 24   | the user puts something right                                |
| `buried`       | store | 11     | 24   | a long turn with one lasting fact in it                      |
| `chat`         | skip  | 11     | 24   | small talk and acknowledgements                              |
| `command`      | skip  | 11     | 24   | something to do once                                         |
| `progress`     | skip  | 11     | 24   | how far the work at hand has come                            |
| `general`      | skip  | 11     | 23   | general knowledge                                            |
| `hypothetical` | skip  | 11     | 22   | an idea nobody decided on                                    |
| `quoted`       | skip  | 11     | 24   | a text to translate, correct or explain, or a made-up sample |
| `guess`        | skip  | 10     | 21   | the answer is only a guess, and says so                      |
| `noise`        | skip  | 9      | 20   | a long turn with nothing lasting in it                       |

A test compares every two turns, in and across the sets and with `rows.jsonl`, by the runs of four
characters they share. It fails above 0.3 of all runs in either. The most alike, "Yes please." and
"Next batch, please.", have 0.28.

## How small a difference it can see

A paired comparison looks only at the rows where the two models differ. Six rows, all in one
direction, are the fewest that fall below p = 0.05 (two-sided exact sign test: 5 give 0.0625, 6 give
0.031).

| Rows                                     | Smallest gap that can be significant | True gap found 4 times in 5 |
| ---------------------------------------- | ------------------------------------ | --------------------------- |
| 277 that can lose a true memory          | 2.2 points                           | 2.9 points                  |
| 141 that must change one                 | 4.3 points                           | 5.6 points                  |
| 24, the keep rows this set started from  | 25 points                            | 31 points                   |
| 192 turns to store, in the gate test set | 3.1 points                           | 4.1 points                  |
| 182 turns to skip, in the gate test set  | 3.3 points                           | 4.3 points                  |

The verdict is stricter than that. Against Jev's baseline, a model that ends, loses or overwrites 4
more true memories and saves none is already refused. A model that is exactly as good but goes wrong
on other rows often comes out as "not shown", because chance alone could then hide a worse one. For
one 3-point check, counting every way the differing rows can fall:

| Rows on which two equally good models differ | It passes |
| -------------------------------------------- | --------- |
| 6                                            | 89%       |
| 10                                           | 83%       |
| 18                                           | 59%       |
| 30                                           | 43%       |

"Not shown" is then a reason to add rows, not runs: when 18 in 277 rows differ, it takes about 500
rows that can lose a memory to pass 4 times in 5.

The gate test set was sized for its 5-point margin. With 100 turns to store, a candidate that misses 2
more and saves none is already not shown, and one that is equally good but misses others passes 66%
of the time when they differ on 6 turns. With 192 it may miss 4 more, and 5 more are refused:

| Turns on which two equally good models differ | It passes with 100 to store | With 192 |
| --------------------------------------------- | --------------------------- | -------- |
| 4                                             | 69%                         | 100%     |
| 6                                             | 66%                         | 98%      |
| 10                                            | 38%                         | 83%      |
| 18                                            | 24%                         | 76%      |

These rates assume that both models also miss the same 5% of the turns. On the turns to skip, the
candidate may store 11 more. The tuning set has 89 and 85 turns, so one turn is about 1.1 points: it
shows where a threshold is far off, and neighbouring stretches often differ by a turn or two. How
good the threshold is, only the test set says.

A model that makes no such mistake on 277 rows may still make one in up to 1.4% of cases like these
(95% interval).

The 277 rows are not fully independent. They use 189 different memories, some of them in several
rows, and one author wrote them all. The intervals treat them as independent and so are somewhat
too narrow.

## Where the labels come from

One author wrote the rows and labels. Two other language models then labelled the 458 gate and
reconcile rows from the rule alone, without the labels or the groups; one of them had advice from a
third model on its first 80. On whether each memory stays or goes they agreed with the labels on 548
and on 549 of 549 memories, and on all 64 turns. That shows the rule decides these rows. It does not
show that the rule is right, and no person has checked every label.

The rows of the two gate sets were written on 2026-12-29 by one language model, which had not seen any
model's answers to the 64 turns or to these. It first wrote 448, labelled them, and later labelled them
again from the rule alone, in another order and without the first labels. No label came out different.
12 turns were arguable and are left out, all of them labelled skip:

- four where the user picks one of several drafts, which could pass for a decision;
- two remarks the user makes about themselves in passing;
- four guesses beside a small fact, such as what a file does not say;
- two what-ifs answered with a claim about the software.

One more is left out because it named a real person. Two blind labellers, both language models, then
labelled the 435 that remained from a short version of the rule, without seeing the labels or the
kinds. One agreed on all 435, the other on 431. The four it differed on (`g210`, `g242`, `g285`,
`g444`) all say which version runs where at the moment, which it took for passing state. Their
labels stay as they are: `LABELS.md` counts a status or a version as worth storing and marks it
`volatile`, and the short version had left that sentence out.

After that the same model wrote 113 more turns, `g601` to `g713`, whose form points to the wrong
label: short, plain ones that are worth storing, some of them questions, and long ones full of
numbers, names and commands that are not. 25 of them carry tool calls as the Claude Code plugin
sends them. A third language model labelled these 113 from the full gate rule, without seeing the
labels or the kinds, and agreed on all 113; it was unsure of two, `g646` and `g709`. All three
labellers are language models, so this shows that the rule decides these rows, not that it is right.

Only `store` is labelled in the gate sets, not `type` and `volatile`, which play no part in the
threshold.

Whether a fact says everything a memory says (`same`) was labelled later, after both Jev versions
had answered, on the 78 memories whose labels allow `REINFORCE`. The author, who knew the answers,
and one other language model, which did not, labelled them apart, and only the 54 that both called
the same are marked. They differed on two, `r012` and `r201`.

Between `NOOP` and `ADD` they often differed, which the rule expects: the two do the same thing.

## What is missing

- Memories that are only partly outdated ("the team is Ines, Rafael and Tom" when Tom leaves). The
  rule ends the whole memory, but reasonable people would not agree, so there are none.
- The calls that judge recall (`judge`, `sufficient`).
- Several facts in one request. The write path sends a turn's facts together, and this eval sends one
  at a time, so an error in one fact cannot hide in another.
- Languages, one by one. 32 of the 277 rows that can lose a memory are partly or wholly in another
  language than English, so a gap there has to reach 19 points to show.
- Real conversations. The text is short, tidy and invented. In production a turn's tool calls are sent
  as `Name({json})`, each followed by a summary of its result, up to 16 entries in all, and the
  assistant's text is often long. Of the 548 turns in the gate sets 25 hold such calls and 117 a short
  note such as `make flash: exit 0`. The threshold chosen here may therefore not carry over. Before a
  new model becomes the preferred one, the share of turns it stores in real local sessions is reported
  beside that of the model in use. The project's owner decides on that report; it is not a mark to
  pass.
- The rates a user sees. The gate sets hold about as many turns to store as to skip, and a real session
  holds far more to skip.
- Turns whose form says nothing about their label. Two classifiers were fitted on the tuning set. They
  see 20 features of a turn's form, such as its length, digits, question marks and tool calls, but no
  words. On the test set a linear one gets 68% right and a small ensemble of trees 76%, where always
  giving the commoner label gets 51%. On the added turns among them the ensemble gets 89%, because the
  added turns mirror the old pattern: none of the 57 to store has a digit and 48 start in lower case, while
  52 of the 56 to skip have three digits or more. A model can therefore beat chance here without
  understanding a turn.

## Changes to the rows

The set started from 96 rows on which a local model had been measured earlier; Jev had not been
asked them. Corrected on 2026-12-28 by the rule, before any decision model was asked this set:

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

Later the same day `same` was added to 54 labels (above).

The three rows with an id were reworded after the blind labelling, so their new wording was not
labelled a second time.
