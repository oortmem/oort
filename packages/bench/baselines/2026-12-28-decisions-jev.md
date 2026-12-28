# Baseline: Jev on the decision eval (2026-12-28)

How often the decision model Oort uses today ends or overwrites a memory that is still true
(CON-215). The rows, the labelling rule and the rule for replacing a model are in
`../eval/decisions/README.md`.

|               |                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------- |
| Model         | `jev-latest`, which answered as `jev-1.14.0`                                                |
| Client        | `@oortmem/decide-jev` 0.11.0, `@typesafe-ai/sdk` 0.7.0 with its default timeout and retries |
| Runs          | 5 runs of 466 rows, 6 calls at a time, no failed or repeated call                           |
| Input tokens  | 364,467 a run: 651 per turn, 811 per reconcile call, on average                             |
| Latency       | Not measured. The machine's load average was 209 to 237 on 10 cores. Rerun when it is idle  |
| Saved answers | `../eval/decisions/results/jev-1.14.0.jsonl`                                                |

## Results

| Metric                                                         | Rows | Rate  | Lowest and highest run | 95% interval  |
| -------------------------------------------------------------- | ---- | ----- | ---------------------- | ------------- |
| True memory ended                                              | 277  | 5.6%  | 5.4% to 6.1%           | 3.6% to 9.2%  |
| True memory lost: ended, or overwritten with something missing | 277  | 7.9%  | 7.6% to 8.7%           | 5.6% to 12.2% |
| True memory ended or overwritten                               | 277  | 9.4%  | 9.0% to 10.1%          | 6.8% to 13.8% |
| Outdated memory left as it was                                 | 141  | 1.3%  | 0.7% to 1.4%           | 0.4% to 5.0%  |
| New fact dropped as a repeat                                   | 316  | 0.0%  | 0.0% to 0.0%           | 0.0% to 1.2%  |
| Turn stored or skipped wrongly                                 | 64   | 7.2%  | 6.3% to 7.8%           | 3.4% to 17.0% |
| Turn stored that was not worth it                              | 28   | 16.4% | 14.3% to 17.9%         | 7.9% to 35.6% |
| Turn skipped that was worth storing                            | 36   | 0.0%  | 0.0% to 0.0%           | 0.0% to 9.6%  |

Repeating a run changes little: 13 of the 466 rows did not come to the same outcome in all five. The
interval comes from the number of rows, not from the runs. The rows are hard on purpose, so these
are not the rates of a real store.

**What goes wrong.** 27 rows end or overwrite a true memory in at least half of the runs: 16 end it
and 11 overwrite it. In 4 of those 11 the fact says everything the memory said, so 23 rows lose
something. An exception taken for a change is the largest group (8 of 13 such rows: "books are
charged 7% VAT" ends "the German storefront charges 19% VAT"). How things were before comes next (3
of 11). Facts about another service, person or place never did it (0 of 38), nor did facts that only
share words with the memory (0 of 11). No new fact was dropped as a repeat.

**Probabilities.** The Brier score is 0.069 for storing a turn and 0.082 for the chosen reconcile
answer. Jev is too careful overall: answers it gives 50 to 70% are right 90% of the time. The
exception is an unsure answer that would end or overwrite a memory:

| Probability of an answer that ends or overwrites | Answers, 5 runs | Right  |
| ------------------------------------------------ | --------------- | ------ |
| below 0.5                                        | 61              | 6.6%   |
| 0.5 to 0.7                                       | 142             | 56.3%  |
| 0.7 to 0.9                                       | 112             | 83.0%  |
| 0.9 to 0.97                                      | 119             | 100.0% |
| 0.97 to 1                                        | 404             | 100.0% |

`observe` applies these whatever their probability. Had it stored the fact beside the memory instead
whenever such an answer was below 0.5, these same answers would give 2.2% ended instead of 5.6%,
3.8% lost instead of 7.9%, and 1.8% outdated memories kept instead of 1.3%. The cut-off was read
from the rows it is scored on, so it is a lead to test on new rows, not a result.

## A second model: `jev-1.16.0`

Three runs the same day, saved beside the first, to try the comparison on real answers.

```sh
pnpm eval decisions compare packages/bench/eval/decisions/results/jev-1.14.0.jsonl \
  packages/bench/eval/decisions/results/jev-1.16.0.jsonl
```

| Check                            | Rows | 1.14.0 wrong | 1.16.0 wrong | Only 1.14.0 | Only 1.16.0 | Difference, points | 95% bound | Margin | Result | Sign p |
| -------------------------------- | ---- | ------------ | ------------ | ----------- | ----------- | ------------------ | --------- | ------ | ------ | ------ |
| True memory ended                | 277  | 16           | 8            | 9           | 1           | -2.9               | -1.0      | +3.0   | pass   | 0.021  |
| True memory lost                 | 277  | 23           | 14           | 12          | 3           | -3.2               | -0.9      | +3.0   | pass   | 0.035  |
| True memory ended or overwritten | 277  | 27           | 15           | 15          | 3           | -4.3               | -1.8      | +3.0   | pass   | 0.008  |
| Outdated memory left as it was   | 141  | 2            | 1            | 1           | 0           | -0.7               | +1.6      | +10.0  | pass   | 1.000  |
| New fact dropped as a repeat     | 316  | 0            | 0            | 0           | 0           | +0.0               | +0.8      | +3.0   | pass   | 1.000  |
| Turn stored or skipped wrongly   | 64   | 5            | 1            | 5           | 1           | -6.3               | +0.4      | +10.0  | pass   | 0.219  |

By the rule, `jev-1.16.0` may replace `jev-1.14.0`: it is not worse by more than a margin on any
check. Two of the six checks, true memory lost and new fact dropped, were added after both versions
had answered. Under the four checks before that it passed as well (with 7 ended rows then, because
`r121`, a rewrite that ends the memory, was not yet counted as an end).

It ends fewer true memories (8 rows against 16, sign test p = 0.021, not corrected for looking at
several checks). That it loses fewer overall is **not shown**. The table's p = 0.035 rests on one
label: whether "waiting longer each time" says everything "with exponential backoff" says (`r201`).
Labelled as the same, it is 22 rows against 14, 11 and 3 of them differing, and p = 0.057.

Exceptions stay its weak point: 8 of 13 rows. It more often overwrites the memory there instead of
ending it. Its latency was not measured either.
