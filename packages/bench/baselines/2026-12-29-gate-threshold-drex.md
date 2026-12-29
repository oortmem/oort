# A gate threshold for Drex (2026-12-29)

Written before Drex or Jev was asked the test set. The rule is in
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
