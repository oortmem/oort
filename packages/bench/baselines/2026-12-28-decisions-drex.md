# Drex on the decision eval (2026-12-28)

Nace.AI's Drex on the same rows, instructions and rule as Jev (CON-216). The rule was fixed before
Drex was asked, and nothing was tuned for it. For Jev see `2026-12-28-decisions-jev.md`.

|               |                                                                                                              |
| ------------- | ------------------------------------------------------------------------------------------------------------ |
| Model         | `drex-max-v2.5`                                                                                              |
| Client        | `drexDecider` from this branch, before a release had it (the file says `decide-jev` 0.11.0)                  |
| Runs          | 3 runs of 466 rows, 6 calls at a time, at most 120 a minute. No failed call; 5 were asked twice, after a 429 |
| Input tokens  | 225,279 a run, 38% fewer than Jev's 364,467, each as its vendor counts them                                  |
| Latency       | Not measured. The machine's load average was 52 to 107 on 10 cores                                           |
| Saved answers | `../eval/decisions/results/drex-max-v2.5.jsonl`                                                              |

## Results

Rows that came out wrong:

| Check                            | Rows | `jev-1.14.0` | `jev-1.16.0` | `drex-max-v2.5` |
| -------------------------------- | ---- | ------------ | ------------ | --------------- |
| True memory ended                | 277  | 16           | 8            | 3               |
| True memory lost                 | 277  | 23           | 14           | 6               |
| True memory ended or overwritten | 277  | 27           | 15           | 6               |
| Outdated memory left as it was   | 141  | 2            | 1            | 3               |
| New fact dropped as a repeat     | 316  | 0            | 0            | 0               |
| Turn stored or skipped wrongly   | 64   | 5            | 1            | 5               |

By the rule, Drex **may replace `jev-1.14.0`**, the model Oort uses today. It loses fewer true memories (sign
test p < 0.001) and passes every check.

By the rule, Drex **may not replace `jev-1.16.0`**. It loses fewer true memories there too (p = 0.008), but
fails the last check: 6.3 points worse, where the bound is 13.5 and the margin 10.

No row came to a different outcome between the three runs.

**What goes wrong.** Drex never stored a turn that was not worth it (0 of 28), and skipped 5 of 36 that
were. In four of them the user asks a question and the fact is in the answer ("Why did the nightly backup
fail?"). The fifth is a deadline the user states. Exceptions are the other weak point: 5 of 13 rows lose
something, against 8 for both Jev versions.

**A lead, not a result.** Drex gave the five skipped turns 0.17 to 0.49, and the turns that were rightly
skipped 0.29 at most. A lower threshold than 0.5 would therefore keep three of them. That was read from the
rows it would be scored on, so it needs new turns first.
