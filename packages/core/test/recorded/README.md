# recorded

Recorded answers that weef is held to. Each is what the reference, hermes-workflows 1.4.11, answered
when it was recorded, unless it is named below. The recordings are played back and never made again.

- `run-fixtures/<name>/{graph,script,trace}.json` — one WOF graph, the child tape it was driven
  with, and the trace the reference wrote for it. Two lanes replay every one of them:
  `packages/core/test/run-recorded.test.ts` in memory and `packages/host/test/conformance.test.ts`
  through `weef`. Both compare the whole trace as weef publishes it, prose included, by `diffRecorded`
  in `packages/core/test/support/observable.ts`, which names the two recorded positions it sets
  aside. No run is excused.
  `branch-prune-pass` and `when-gate-hold` carry the `verdict` and `runner_exit` that
  hermes-workflows v2.9.4 records, since 1.4.11 has no skip ledger; the rest of both
  files is the older recording. `harvest-policy-validate` and `harvest-policy-unfinished` are
  v2.9.4's whole. `consolidate-batch-failed` carries weef's answer, which `docs/DIFFERENCES.md`
  describes: a consolidate step whose batches took nothing in fails.
- `mutations/` — the validator mutation corpus, replayed by `packages/core/test/validate-probes.test.ts`. See `mutations/README.md`.
- `oracle/` — what the reference's own pure helpers answered, replayed by `packages/core/test/oracle.test.ts`
  and `packages/core/test/partial-law.test.ts`.

The `answer-*` fixtures are the answer-harvest law: each tape says what the child PRINTED (`reply`,
verbatim stdout — a bare json object, prose around a trailing object, two fences, a broken fence,
plain prose) and never what the harvest found, so the recorded trace is the law's own verdict. Their
pure corners, including the shapes no graph can reach, are pinned by `packages/core/test/answer.test.ts`
against `packages/core/test/fixtures/harvest-cases.json`, which holds what the reference's
`extract_json`, `_harvest_death` and `_harvest_workdir` parse gate answered.

A fixture whose law is a TIMED one needs its pause placed on the durable lane deliberately, and the
`drain-straggler-*` set is the worked example: the straggler's pause sits PAST the node's own wall
and the drain window is wide, so it is the DRAIN that kills the child on both sides of the proof and
not the wall — and a durable straggler therefore has time to get its first sentence into the store
before the kill, which is what makes its `log_bytes` non-zero there. A pause inside the wall proves
the opposite law by accident, and a narrow window makes the two engines disagree about which guard
fired rather than about the law under test.

## Adding a graph

Nothing in this repository records a fixture: a new one is written by hand, and a person reads it.

- In `mutations/`: write `<id>.json`, the graph, and add its record to `verdicts.jsonl`. `mutations/README.md` names the fields.
- In `run-fixtures/`: write `graph.json`, the child tape `script.json`, and the trace that the run must leave as `trace.json`.
