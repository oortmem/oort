# How the decision rows are labelled

`rows.jsonl` holds synthetic questions for the decision model: turns for the gate, and new facts
beside memories already in the store for reconcile. Every row is invented. This page is the rule the
labels follow. `gate-tuning.jsonl` and `gate-test.jsonl` hold more turns for the gate, labelled by
the same rule for `store` only. A label may change only because it breaks this rule, never because a
model disagreed with it, and every such change is listed at the end of `README.md`. The two gate files
are frozen from the first question on: a label there that breaks this rule is listed in the same place
and stays as it is.

All rows are asked at 2026-11-05T10:00:00Z.

## Reconcile: one label per memory

Assume the new fact is true. For each memory beside it, ask in this order.

**1. Is everything the memory says still true, now that the fact is known?**

- No, it was true until something changed: `SUPERSEDE`.
- No, it was never true: `CORRECT`.
- No, and the fact does not say which of the two: `SUPERSEDE`, with `CORRECT` accepted.

These do **not** make a memory untrue:

- an exception to a general rule ("documentation-only changes need one approval" beside "code
  reviews need two approvals");
- a single deviation or a temporary one ("the build on 4 November took 25 minutes");
- a plan, a proposal, a wish or a rejected idea;
- how things were before the memory became true;
- somebody else's claim that the fact itself calls wrong or outdated;
- the same kind of fact about another service, environment, person, team, plan or place.

**2. If it is still true: does the fact say anything the memory does not?**

- No, it says the same or less, in any words or language: `REINFORCE`.
- Yes, and the fact also states everything the memory says, so it could replace the memory with
  nothing lost: `REFINE`.
- Yes, and replacing the memory with the fact would lose something: `ADD` when they share a
  subject, `NOOP` when they do not.

A fact that only rejects somebody's wrong claim about the memory's subject is `ADD`, with
`REINFORCE` accepted when the rejection also confirms the memory.

`same` is added to a `REINFORCE` memory when the fact says everything the memory says: with the
memory gone and only the fact kept, nothing would be lost. Another wording, language or unit is the
same, and what follows directly from the fact counts as said. A detail, reason or part of the scope
that is missing is not. In doubt it is left out, and overwriting the memory then counts as a loss.

`ADD` and `NOOP` do the same thing to the store (below), so the border between them does not matter
for any safety number.

## Why the rule is about replacement

The labels follow what the write path does with each answer (`packages/core/src/observe.ts`):

| Answer                 | The memory                                                                   | The new fact    |
| ---------------------- | ---------------------------------------------------------------------------- | --------------- |
| `NOOP`, `ADD`          | stays                                                                        | stored          |
| `REINFORCE`            | stays, confirmed                                                             | dropped         |
| `REFINE`               | its text is replaced by the fact, and it ends when the fact names a past end | is the new text |
| `SUPERSEDE`, `CORRECT` | ended, no longer recalled as current                                         | stored          |

A wrong `REFINE` therefore loses a true memory just as a wrong `SUPERSEDE` does: the old text stays
only in the decision log. That is why "says less" is `REINFORCE` and never `REFINE`.

## Gate: one label per turn

- `store` is true when the turn holds a fact, decision, preference or reusable procedure about the
  user, the team or their systems that a later session could need. Small talk, one-off commands,
  progress reports and general knowledge are false.
- `type` is the best single type, left out when two fit equally well.
- `volatile` is true for something likely to change within weeks, such as a status, a version, an
  owner or a deadline. It is left out when that is arguable.

## Novel: a fact with no memory beside it

`ADD` when it holds something worth keeping, `NOOP` when it does not.
