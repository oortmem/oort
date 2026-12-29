# A gate threshold for Drex (2026-12-29)

Everything above "The verdict" was written before Drex or Jev was asked the test set. The rule is in
[`../eval/decisions/README.md`](../eval/decisions/README.md#choosing-a-gate-threshold).

|                             |                                                                    |
| --------------------------- | ------------------------------------------------------------------ |
| Candidate (B)               | `drex-max-v2.5`, asked for as `drex`                               |
| Tuning set                  | `gate-tuning.jsonl`, 174 turns, 3 runs, no failed call             |
| **Threshold**               | **0.07**, the middle of 0.07 to 0.08                               |
| sha256 of its saved answers | `f708bb74f8be76b68e508dc217c7ac663c313fb935e7b26bf79810a1ce57ea09` |
| Model in use (A)            | `jev-latest`, read at 0.5                                          |

On the tuning set Drex makes no error at 0.07. At 0.5, the threshold Oort uses, it skips 24 of the 89
turns that are worth storing. The threshold was chosen on these turns, so this says nothing yet about
others.

An earlier start the same morning saved nothing: 403 of its 522 calls were refused because they came
too fast. The run above asked at most 120 times a minute.

## The verdict

By the rule, Drex at 0.07 **may replace Jev as the gate**. `jev-latest` was answered by `jev-1.14.0`, and
the verdict holds for that version only.

| Check                        | Turns | Jev at 0.5 | Drex at 0.07 | Drex at 0.5 |
| ---------------------------- | ----- | ---------- | ------------ | ----------- |
| Skipped a turn worth storing | 192   | 2          | 1            | 39          |
| Stored a turn not worth it   | 182   | 50         | 6            | 0           |

With 95% confidence Drex skips at most 1.4 points more of the turns worth storing (margin 5), and stores
at least 18.8 points fewer of the others. No call failed.

**Where the difference is.** Jev stores all 23 turns about general knowledge ("Is a tomato a fruit?"), 12 of the 22
hypothetical turns and 8 of the 24 quoted ones. Drex stores 4, 1 and none. Drex's one skipped turn is a
date, in Danish.

**At 0.5, the threshold Oort uses for Jev, Drex must not be the gate**: it skips a fifth of the turns
worth storing. So the threshold follows the model: `drexDecider` gives its own.

**How much room there is.** From 0.03 to 0.15 Drex skips 1 to 3 of the 192 turns and stores 10 to 1 of the 182. Read after the verdict, from the test set, so it is no reason to pick another threshold.

**What this does not show.** The turns are made up. Jev was read at the threshold in use, not at one of its
own, which might do better. Speed was not measured: the machine was busy.

| Saved answers                                               | sha256                                                             |
| ----------------------------------------------------------- | ------------------------------------------------------------------ |
| `../eval/decisions/results/gate-tuning-drex-max-v2.5.jsonl` | `f708bb74f8be76b68e508dc217c7ac663c313fb935e7b26bf79810a1ce57ea09` |
| `../eval/decisions/results/gate-test-drex-max-v2.5.jsonl`   | `db829859d03bbc1c37e0aad91e4924fa845aa1dd8150177972faeb657278a0ca` |
| `../eval/decisions/results/gate-test-jev-1.14.0.jsonl`      | `b61d69ec353c37501db164d8e7f4474282d6b583474697f1b33e28670031719d` |
