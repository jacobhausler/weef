# mutations: recorded verdicts on wf/1 graphs

Every file here is what the reference, hermes-workflows 1.4.11, answered when the corpus was recorded. The
recordings are played back and never made again. `packages/core/test/validate-probes.test.ts` puts each graph to
weef's validator and compares the answer with the recorded one, and `agree` is true for all 798 records.

Every verdict came from the reference's own validator, `wf.py validate --json`, with an empty home, a fixed `PATH`
and fixed roots for programs. `corpus-env.ts` in the folder above gives weef the same host.

- `<id>.json` — one mutation per file: a graph dict, or raw file bytes for the malformed-JSON /
  oversize-envelope cases.
- `verdicts.jsonl` — one record per mutation: `{id, row, rule, expected, agree, exit_code, envelope}`.
  `row` is the grammar row the mutation belongs to; `expected` ∈ accept | reject | warn | exit2
  (intended) or record (harvested, verdict-only); `agree` is intent vs reference and is true for all
  798. Env-dir paths are scrubbed to `<PINNED-ENV>`.

Counts: 798 verdicts — 142 accept, 286 reject, 7 warn, 3 exit2 (438 synthetic: 145 distinct grammar
rows, 133 of them with at least one accept and nine with two, including `agent.on_fail`, plus one
minimal graph per validate-exercisable rejection rule) + 360 recorded graphs AST-harvested from the
reference's own `tests/*.py` (deduped by canonical bytes; source test:line in `rule`).

## Adding a mutation

There is no recorder: the verdict goes in by hand and is read by a person. Write `<id>.json` (the graph, or the raw bytes) and
add the line to `verdicts.jsonl`. `expected` is what the mutation is meant to prove, `envelope` is the answer that the validator
must give, and `agree` is true only when a person has read that answer against the intent. The replay compares the accept or reject
verdict and the (node, field) pairs with their counts. The text of a message is free. For exit2 records it compares the refusal at the
same byte ceiling.
