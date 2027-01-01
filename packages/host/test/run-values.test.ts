// A saved graph is filled once, by core, after `where` and `by` chose its steps and their texts: its echo output,
// gate options and check argv are filled there; a graph file keeps them as written; and a check that `where` drops
// warns of nothing. `validate --from` and `library --check` ask the same function and say the same.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { agent, box, until } from "./support/box.ts";

const standin = join(import.meta.dirname, "support/standin-adapter.ts");
const atWith = (harnesses: object = { standin: { module: standin } }) => box({ "*": { says: { ok: true } } }, { harnesses });

const stepOf = (view: { readonly steps?: readonly { readonly id?: string }[] }, id: string): Record<string, unknown> | undefined =>
  (view.steps ?? []).find((step) => step["id"] === id) as Record<string, unknown> | undefined;

test("a saved graph is filled once, after where and by chose the steps and their texts", async () => {
  const at = atWith();
  const file = at.file("painted.json", {
    name: "painted",
    params: { size: { kind: "tune", domain: ["small", "big"], default: "small" }, colour: { kind: "tune", domain: ["red", "blue"] } },
    nodes: [
      { id: "says", type: "echo", output: "plain", by: { size: { small: { output: "colour {run.colour}" } } } },
      { id: "one", type: "agent", goal: "read", where: { param: "colour", in: ["red"] } },
    ],
  });
  await at.ok("save", "painted", file);
  const run = await at.ok("run", "--from", "painted", "--values", '{"colour":"blue"}');
  const { view } = await at.ok("wait", String(run.run), "--detail");
  assert.equal(stepOf(view, "says")?.["output"], "colour blue");
  assert.equal(stepOf(view, "one"), undefined, "a step the choice dropped is still in the run");
});

test("a saved graph and the same graph with its values written in by hand run alike", async () => {
  const at = atWith();
  const withRef = at.file("with-ref.json", { name: "with-ref", params: { x: { kind: "pin" } }, nodes: [{ id: "e", type: "echo", output: "said {run.x}" }] });
  const byHand = at.file("by-hand.json", { name: "by-hand", nodes: [{ id: "e", type: "echo", output: "said v" }] });
  await at.ok("save", "with-ref", withRef);
  await at.ok("save", "by-hand", byHand);
  const one = await at.ok("run", "--from", "with-ref", "--values", '{"x":"v"}');
  const two = await at.ok("run", "--from", "by-hand");
  const first = await at.ok("wait", String(one.run), "--detail");
  const second = await at.ok("wait", String(two.run), "--detail");
  assert.deepEqual(stepOf(first.view, "e")?.["output"], stepOf(second.view, "e")?.["output"]);
  assert.equal(stepOf(first.view, "e")?.["output"], "said v");
});

test("a check that where drops warns of nothing", async () => {
  const at = atWith();
  const file = at.file("drop.json", {
    name: "drop",
    params: { size: { kind: "tune", domain: ["small", "big"], default: "small" }, prog: { kind: "tune", domain: ["/bin/true"], default: "/bin/true" } },
    nodes: [
      { id: "a", type: "agent", goal: "use {run.prog}" },
      { id: "g", type: "gate", after: ["a"], wait: { every_s: 1, timeout_s: 10, until_argv: ["{run.prog}"] }, where: { param: "size", in: ["big"] } },
    ],
  });
  const dry = await at.ok("run", file, "--dry-run");
  assert.equal((dry.warnings ?? []).some((line: string) => /not executable/u.test(line)), false, JSON.stringify(dry.warnings));
  const saved = await at.ok("save", "dropped", file);
  assert.equal((saved.warnings ?? []).some((line: string) => /not executable/u.test(line)), false, JSON.stringify(saved.warnings));
});

test("validate --from and library --check ask the same function and agree with several harnesses", async () => {
  const at = atWith({ a: { module: standin }, b: { module: standin } });
  const file = at.file("g.json", { name: "g", nodes: [{ id: "e", type: "echo", output: "ok" }] });
  await at.ok("save", "g", file);
  const validated = await at.ok("validate", "--from", "g");
  const checked = await at.ok("library", "g", "--check");
  assert.equal(validated.ok, true);
  assert.equal(checked.check.ok, true);
  assert.deepEqual(checked.check.warnings, validated.warnings);
  assert.match(JSON.stringify(validated.warnings), /no harness is preferred/u);
  const { check } = await at.ok("library", "g", "--check", "--on", "a");
  assert.deepEqual(check.warnings, (await at.ok("validate", "--from", "g", "--on", "a")).warnings);
});

test("a graph file that includes a saved graph fills the saved steps only, and its own check argv stays refused", async () => {
  const at = atWith();
  const sub = at.file("sub.json", { name: "sub", nodes: [{ id: "e", type: "echo", output: "said {run.x}" }, { id: "f", type: "echo", output: "again {run.x}" }] });
  await at.ok("save", "sub", sub);
  const both = at.file("both.json", {
    name: "both",
    params: { x: { kind: "pin" } },
    include: [{ as: "sub", use: "sub" }, { as: "too", use: "sub" }],
    nodes: [{ id: "own", type: "echo", output: "own {run.x}" }],
  });
  const run = await at.ok("run", both, "--values", '{"x":"v"}');
  const { view } = await at.ok("wait", String(run.run), "--detail");
  assert.equal(stepOf(view, "own")?.["output"], "own {run.x}");
  assert.equal(stepOf(view, "sub__e")?.["output"], "said v");
  assert.equal(stepOf(view, "sub__f")?.["output"], "again v");
  assert.equal(stepOf(view, "too__e")?.["output"], "said v");
  // Nobody is asked for a value of a text that stays as it is.
  const literal = at.file("literal.json", { name: "literal", include: [{ as: "sub", use: "sub", seeds: { x: "v" } }], nodes: [{ id: "own", type: "echo", output: "write {run.y} into a goal" }] });
  await at.ok("run", literal, "--dry-run");

  const mixed = at.file("mixed.json", {
    name: "mixed",
    params: { size: { kind: "tune", domain: ["s", "l"], default: "s" }, x: { kind: "pin" }, f: { kind: "pin" } },
    include: [{ as: "sub", use: "sub" }],
    nodes: [
      { id: "own", type: "echo", output: "own {run.x}" },
      { id: "g", type: "gate", by: { size: { s: { wait: { every_s: 1, timeout_s: 10, until_argv: ["/bin/test", "-f", "{run.f}"] } } } } },
    ],
  });
  const refused = await at.weef("run", mixed, "--values", '{"x":"v","f":"/tmp/x"}', "--dry-run");
  assert.equal(refused.code, 2, JSON.stringify(refused.out));
  assert.equal(refused.out.refused.errorType, "unbound_run_ref");
  assert.match(refused.out.refused.error, /node 'g' wait\.until_argv/u);
});

test("a saved graph's check argv is filled once, and a graph file's stays refused with the way out", async () => {
  const at = atWith();
  const file = at.file("cs.json", {
    name: "cs",
    run_context: { required: ["x"] },
    nodes: [{ id: "g", type: "gate", wait: { every_s: 1, timeout_s: 10, until_argv: ["/bin/test", "-f", "{run.x}"] } }],
  });
  await at.ok("save", "cs", file);
  const validated = await at.ok("validate", "--from", "cs");
  const checked = await at.ok("library", "cs", "--check");
  assert.equal(validated.ok, true);
  assert.equal(checked.check.ok, true);

  const dry = await at.ok("run", "--from", "cs", "--values", '{"x":"/tmp/x"}', "--dry-run");
  const asks = String(dry.needs?.[0]?.asks ?? "");
  assert.match(asks, /\/bin\/test -f \/tmp\/x/u);
  assert.doesNotMatch(asks, /\{run\./u);
  const leftover = await at.weef("run", "--from", "cs", "--values", '{"x":"{run.y}"}', "--dry-run");
  assert.equal(leftover.code, 2, JSON.stringify(leftover.out));
  assert.equal(leftover.out.refused.errorType, "unbound_run_ref");

  const refused = await at.weef("run", file, "--values", '{"x":"/tmp/x"}', "--dry-run");
  assert.equal(refused.code, 2, JSON.stringify(refused.out));
  assert.equal(refused.out.refused.errorType, "unbound_run_ref");
  assert.match(refused.out.refused.error, /write the value into the argv element literally \(or hand it to the probe through a file\)/u);
});

test("one refusal names every value that a saved graph lacks, also beside its contract", async () => {
  const at = atWith();
  await at.ok("save", "three", at.file("three.json", { name: "three", run_context: { required: ["a"], defaults: { d: "dd" } }, nodes: [{ id: "x", type: "agent", goal: "{run.a} {run.b} {run.d}" }, { id: "e", type: "echo", output: "{run.c}" }] }));
  const { out } = await at.weef("run", "--from", "three", "--dry-run");
  assert.deepEqual(out.refused.errors.map(({ field }: { readonly field: string }) => field), ["a", "b", "c"]);
  // A file that includes it needs its own contract's keys besides.
  const around = at.file("around.json", { name: "around", include: [{ as: "t", use: "three" }], run_context: { required: ["own"] }, nodes: [{ id: "o", type: "echo", output: "{run.own}" }] });
  const { out: file } = await at.weef("run", around, "--dry-run");
  assert.deepEqual(file.refused.errors.map(({ field }: { readonly field: string }) => field), ["a", "b", "c", "d", "own"]);
});

test("a map with no value says nothing to a saved graph, and a text cannot stand for the keys of its contract", async () => {
  const at = atWith();
  await at.ok("save", "own", at.file("own.json", { name: "own", nodes: [{ id: "e", type: "echo", output: "hi" }] }));
  await at.ok("run", "--from", "own", "--values", "{}", "--dry-run");
  await at.ok("save", "needs", at.file("needs.json", { name: "needs", run_context: { required: ["a"] }, nodes: [{ id: "e", type: "agent", goal: "do {run.a}" }] }));
  const { out } = await at.weef("run", "--from", "needs", "--values", at.file("text.json", "please hurry"), "--dry-run");
  assert.equal(out.refused.errorType, "run_context_contract_seed");
});

test("a step that where drops is not asked for the model it would have", async () => {
  const at = atWith();
  const file = at.file("dropped.json", { name: "dropped", params: { size: { kind: "tune", domain: ["s", "l"], default: "s" } }, nodes: [{ id: "e", type: "echo", output: "hi" }, { id: "a", type: "agent", goal: "do", model: "nope-9", where: { param: "size", in: ["l"] } }] });
  await at.ok("run", file, "--dry-run");
  await at.ok("save", "dropped", file);
  await at.ok("run", "--from", "dropped", "--dry-run");
});

test("a patch of a run from a saved graph is filled with the values of the run", async () => {
  const at = atWith();
  await at.ok("save", "held", at.file("held.json", { name: "held", nodes: [{ id: "hold", type: "gate", question: "go?", options: ["yes", "no"] }, { id: "e", type: "echo", after: ["hold"], output: "was {run.x}" }] }));
  const run = String((await at.ok("run", "--from", "held", "--values", '{"x":"v"}')).run);
  await at.ok("wait", run);
  await at.ok("amend", run, "--patch", at.file("patch.json", { nodes: { e: { output: "now {run.x}" } } }));
  await at.ok("release", run, "hold", "yes");
  const { view } = await at.ok("wait", run, "--detail");
  assert.equal(stepOf(view, "e")?.["output"], "now v");
});

test("a saved graph asks for a value that is left only in a bead_close, and starts with it", async () => {
  const at = box({ "*": { says: { ok: true } } }, { harnesses: { values: { module: join(import.meta.dirname, "support/values-adapter.ts") } } });
  await at.ok("save", "close", at.file("close.json", {
    name: "close",
    params: { size: { kind: "tune", domain: ["s", "l"], default: "s" }, id: { kind: "pin" } },
    nodes: [
      { id: "a", type: "agent", goal: "do {run.id}", where: { param: "size", in: ["l"] } },
      { id: "b", type: "agent", goal: "do", bead_close: { store: "/tmp/none", id: "{run.id}" } },
    ],
  }));
  const { code, out } = await at.weef("run", "--from", "close", "--dry-run");
  assert.equal(code, 2, JSON.stringify(out));
  assert.match(out.refused.error, /id: required pin is unbound/u);
  await at.ok("run", "--from", "close", "--values", '{"id":"b-1"}', "--dry-run");
});

test("a profile is judged as the choice left it, and a by case that was not chosen is no guess", async () => {
  const at = box({ "*": { says: { ok: true } } }, { harnesses: { values: { module: join(import.meta.dirname, "support/values-adapter.ts") } } });
  const file = (fallback: string) => at.file(`by-${fallback}.json`, {
    name: `by-${fallback}`,
    params: { size: { kind: "tune", domain: ["s", "l"], default: fallback }, who: { kind: "pin" } },
    nodes: [{ id: "a", type: "agent", goal: "do {run.who}", profile: "who", by: { size: { l: { profile: "{run.who}" } } } }],
  });
  // The case `l` was not chosen: the step's own literal profile stands and the harness refuses it.
  const literal = await at.weef("validate", file("s"));
  assert.equal(literal.code, 2, JSON.stringify(literal.out));
  assert.match(literal.out.refused.error, /profile 'who' cannot be used/u);
  // The chosen case fills the profile from a value nobody gave, so it is left out of the judge and warned once.
  const guessed = await at.weef("validate", file("l"));
  assert.equal(guessed.code, 0, JSON.stringify(guessed.out));
  assert.deepEqual((guessed.out.warnings as readonly string[]).filter((line) => line.includes("not judged by the harness")),
    ["step 'a' was not judged by the harness: nobody gave a value for its profile '{run.who}'"]);
});

test("a key the harness refuses anyway is refused at once, before any value is asked for", async () => {
  // The stand-in does not serve `bead_close`: no value could make the step start, so a saved graph without one is not asked.
  const at = atWith();
  await at.ok("save", "close", at.file("close.json", {
    name: "close",
    run_context: { required: ["id"] },
    nodes: [{ id: "b", type: "agent", goal: "do {run.id}", bead_close: { store: "/tmp/none", id: "{run.id}" } }],
  }));
  const contract = await at.weef("run", "--from", "close", "--dry-run");
  assert.equal(contract.code, 2, JSON.stringify(contract.out));
  assert.equal(contract.out.refused.errorType, "host_bound_key", JSON.stringify(contract.out));

  const params = at.file("params.json", {
    name: "params",
    params: { size: { kind: "tune", domain: ["s", "l"], default: "s" }, id: { kind: "pin" } },
    nodes: [
      { id: "a", type: "agent", goal: "do {run.id}", where: { param: "size", in: ["l"] } },
      { id: "b", type: "agent", goal: "do", bead_close: { store: "/tmp/none", id: "{run.id}" } },
    ],
  });
  await at.ok("save", "params", params);
  const pin = await at.weef("run", "--from", "params", "--dry-run");
  assert.equal(pin.code, 2, JSON.stringify(pin.out));
  assert.equal(pin.out.refused.errorType, "host_bound_key", JSON.stringify(pin.out));

  // A step that `where` takes away is still no step of the launch, and its key is no refusal.
  const dropped = at.file("dropped.json", {
    name: "dropped",
    params: { size: { kind: "tune", domain: ["s", "l"], default: "s" }, who: { kind: "pin" } },
    nodes: [
      { id: "a", type: "agent", goal: "do {run.who}" },
      { id: "b", type: "agent", goal: "do", bead_close: { store: "/tmp/none", id: "b-1" }, where: { param: "size", in: ["l"] } },
    ],
  });
  await at.ok("run", dropped, "--values", '{"size":"s","who":"w"}', "--dry-run");

  // A graph file's check is never filled: a contract value it lacks is not asked for before that.
  const argv = at.file("argv-file.json", {
    name: "argv-file",
    run_context: { required: ["a"] },
    nodes: [
      { id: "e", type: "agent", goal: "use {run.a}" },
      { id: "g", type: "gate", after: ["e"], wait: { every_s: 1, timeout_s: 10, until_argv: ["/bin/test", "-f", "{run.a}"] } },
    ],
  });
  const unfilled = await at.weef("run", argv, "--dry-run");
  assert.equal(unfilled.code, 2, JSON.stringify(unfilled.out));
  assert.equal(unfilled.out.refused.errorType, "unbound_run_ref", JSON.stringify(unfilled.out));
});

test("a params violation is answered as it stands, not behind a key the harness refuses", async () => {
  const at = atWith();
  const file = at.file("params-key.json", {
    name: "params-key",
    params: { size: { kind: "tune", domain: ["s", "l"], default: "s" }, id: { kind: "pin" } },
    nodes: [
      { id: "a", type: "agent", goal: "do {run.id}", where: { param: "size", in: ["l"] } },
      { id: "b", type: "agent", goal: "do", bead_close: { store: "/tmp/none", id: "{run.id}" }, where: { param: "size", in: ["s"] } },
    ],
  });
  await at.ok("save", "params-key", file);
  // A mistyped value and a mistyped key are the contract's to answer: the default the refusal keeps leaves the
  // step with the harness key in the graph, and that key is no word to hide the binding behind.
  for (const values of ['{"size":"L","id":"b-1"}', '{"sise":"l","id":"b-1"}']) {
    const { code, out } = await at.weef("run", "--from", "params-key", "--values", values, "--dry-run");
    assert.equal(code, 2, JSON.stringify(out));
    assert.equal(out.refused.errorType, "params_contract", JSON.stringify(out));
  }
  const graphFile = await at.weef("run", file, "--values", '{"size":"L","id":"b-1"}', "--dry-run");
  assert.equal(graphFile.out.refused.errorType, "params_contract", JSON.stringify(graphFile.out));
  const validated = await at.weef("validate", "--from", "params-key", "--values", '{"size":"L","id":"b-1"}', "--dry-run");
  assert.equal(validated.out.refused.errorType, "params_contract", JSON.stringify(validated.out));
  // A binding the contract takes is answered by the harness key the graph would need.
  const bound = await at.weef("run", "--from", "params-key", "--values", '{"size":"s","id":"b-1"}', "--dry-run");
  assert.equal(bound.out.refused.errorType, "host_bound_key", JSON.stringify(bound.out));
});

test("a tune without a default that drives by is named, not the profile it has not chosen", async () => {
  const at = box({ "*": { says: { ok: true } } }, { harnesses: { values: { module: join(import.meta.dirname, "support/values-adapter.ts") } } });
  const graph = {
    name: "unchosen",
    params: { size: { kind: "tune", domain: ["s", "l"] } },
    nodes: [{ id: "a", type: "agent", profile: "nobody", goal: "do {run.size}", by: { size: { s: { profile: "reviewer" }, l: { profile: "reviewer" } } } }],
  };
  await at.ok("save", "unchosen", at.file("unchosen.json", graph), "--on", "values");
  for (const argv of [
    ["run", "--from", "unchosen", "--on", "values", "--dry-run"],
    ["run", at.file("unchosen-file.json", graph), "--on", "values", "--dry-run"],
  ]) {
    const { code, out } = await at.weef(...argv);
    assert.equal(code, 2, JSON.stringify(out));
    assert.equal(out.refused.errorType, "params_contract", JSON.stringify(out));
    assert.match(out.refused.error, /size: required tune is unbound, and it has no default/u);
    assert.doesNotMatch(out.refused.error, /profile/u);
  }
  const chosen = await at.weef("run", "--from", "unchosen", "--on", "values", "--values", '{"size":"s"}', "--dry-run");
  assert.equal(chosen.code, 0, JSON.stringify(chosen.out));
});

test("what is refused of one step is said first, also while the choice of another step is open", async () => {
  const at = box({ "*": { says: { ok: true } } }, { harnesses: { standin: { module: standin }, values: { module: join(import.meta.dirname, "support/values-adapter.ts") } } });
  const open = at.file("open.json", {
    name: "open",
    params: { size: { kind: "tune", domain: ["s", "l"] }, x: { kind: "pin" } },
    nodes: [
      { id: "a", type: "agent", goal: "own {run.x}", by: { size: { s: { goal: "small {run.x}" }, l: { goal: "large {run.x}" } } } },
      { id: "b", type: "agent", goal: "do", profile: "reviewer" },
    ],
  });
  await at.ok("save", "open", open, "--on", "values");
  for (const values of [[], ["--values", '{"size":"s","x":"v"}']]) {
    const { code, out } = await at.weef("run", "--from", "open", "--on", "standin", ...values, "--dry-run");
    assert.equal(code, 2, JSON.stringify(out));
    assert.match(out.refused.error, /profile 'reviewer' cannot be used: this host has \[\]/u);
  }

  // `rework` is refused on every harness, so no value is asked for first.
  for (const block of [{ run_context: { required: ["x"] } }, { params: { x: { kind: "pin" } } }, {}]) {
    const loop = at.file("loop.json", {
      name: "loop", ...block,
      nodes: [{ id: "a", type: "agent", goal: "do {run.x}" }, { id: "b", type: "agent", goal: "judge", after: ["a"], rework: { to: "a", max_iters: 2 } }],
    });
    const { code, out } = await at.weef("run", loop, "--on", "standin", "--dry-run");
    assert.equal(code, 2, JSON.stringify(out));
    assert.match(out.refused.error, /^rework: /u, JSON.stringify(block));
  }

  // The reference in `bead_close` has no value, and the profile of the other step is wrong whatever it is.
  const close = at.file("close.json", {
    name: "close",
    nodes: [
      { id: "a", type: "agent", goal: "do", bead_close: { store: "/tmp/none", id: "{run.id}" } },
      { id: "b", type: "agent", goal: "do", profile: "nobody" },
    ],
  });
  const wrong = await at.weef("run", close, "--on", "values", "--dry-run");
  assert.equal(wrong.code, 2, JSON.stringify(wrong.out));
  assert.match(wrong.out.refused.error, /profile 'nobody' cannot be used/u);
});

test("a profile or model the harness refuses is refused before a value is asked for", async () => {
  const at = box({ "*": { says: { ok: true } } }, { harnesses: { standin: { module: standin }, values: { module: join(import.meta.dirname, "support/values-adapter.ts") } } });
  // A graph file: no value of the contract can make the model known.
  const badModel = at.file("bad-model.json", {
    name: "bad-model",
    run_context: { required: ["a"] },
    nodes: [{ id: "e", type: "agent", goal: "use {run.a}", model: "nope-9" }],
  });
  const model = await at.weef("run", badModel, "--on", "standin", "--dry-run");
  assert.equal(model.code, 2, JSON.stringify(model.out));
  assert.match(model.out.refused.error, /unknown model 'nope-9'/u);
  // A saved graph kept with a profile the harness that saved it serves, run where no profile is served.
  const literal = at.file("literal-profile.json", {
    name: "literal-profile",
    run_context: { required: ["x"] },
    nodes: [{ id: "e", type: "agent", goal: "use {run.x}", profile: "reviewer" }],
  });
  await at.ok("save", "literal-profile", literal, "--on", "values");
  for (const values of [[], ["--values", '{"x":"v"}']]) {
    const { code, out } = await at.weef("run", "--from", "literal-profile", "--on", "standin", ...values, "--dry-run");
    assert.equal(code, 2, JSON.stringify(out));
    assert.match(out.refused.error, /profile 'reviewer' cannot be used: this host has \[\]/u);
  }
  // The same for a profile held as a reference: a harness that serves none has nothing to bind it to.
  const ref = at.file("ref-profile.json", {
    name: "ref-profile",
    run_context: { required: ["who"] },
    nodes: [{ id: "e", type: "agent", goal: "use {run.who}", profile: "{run.who}" }],
  });
  await at.ok("save", "ref-profile", ref, "--on", "values");
  const asked = await at.weef("run", "--from", "ref-profile", "--on", "standin", "--dry-run");
  assert.equal(asked.code, 2, JSON.stringify(asked.out));
  assert.match(asked.out.refused.error, /profile '\{run\.who\}' cannot be used: this host has \[\]/u);
  // A host that serves profiles leaves a reference to be asked for, not judged yet.
  const pending = await at.weef("run", "--from", "ref-profile", "--on", "values", "--dry-run");
  assert.equal(pending.code, 2, JSON.stringify(pending.out));
  assert.equal(pending.out.refused.errorType, "missing_run_context_keys", JSON.stringify(pending.out));
  // A graph file whose binding lacks a key: the key the value would reach is refused first.
  const close = at.file("close-file.json", {
    name: "close-file",
    nodes: [{ id: "b", type: "agent", goal: "do", bead_close: { store: "/tmp/none", id: "{run.id}" } }],
  });
  const binding = await at.weef("run", close, "--on", "standin", "--values", '{"x":"v"}', "--dry-run");
  assert.equal(binding.code, 2, JSON.stringify(binding.out));
  assert.equal(binding.out.refused.errorType, "host_bound_key", JSON.stringify(binding.out));
});

test("one refusal names every value a params graph lacks, tunes without a default among them", async () => {
  const at = atWith();
  const three = at.file("three-params.json", {
    name: "three-params",
    params: { colour: { kind: "tune", domain: ["red", "blue"] }, tone: { kind: "tune", domain: ["calm", "loud"] }, who: { kind: "pin" } },
    nodes: [{ id: "e", type: "echo", output: "{run.colour} {run.who} {run.tone}" }],
  });
  await at.ok("save", "three-params", three);
  const { out } = await at.weef("run", "--from", "three-params", "--dry-run");
  assert.equal(out.refused.errorType, "params_contract", JSON.stringify(out));
  assert.deepEqual(out.refused.errors.map(({ node }: { readonly node: string }) => node), ["colour", "tone", "who"]);
  const one = at.file("one-tune.json", {
    name: "one-tune",
    params: { colour: { kind: "tune", domain: ["red", "blue"] } },
    nodes: [{ id: "e", type: "echo", output: "{run.colour}" }],
  });
  await at.ok("save", "one-tune", one);
  const single = await at.weef("run", "--from", "one-tune", "--dry-run");
  assert.equal(single.code, 2, JSON.stringify(single.out));
  assert.match(single.out.refused.error, /colour: required tune is unbound, and it has no default/u);
});

test("the seeds of an include reach a text that a by case brings in", async () => {
  const at = atWith();
  await at.ok("save", "sub-seeded", at.file("sub-seeded.json", {
    name: "sub-seeded",
    params: { size: { kind: "tune", domain: ["s", "l"], default: "s" }, colour: { kind: "pin" } },
    nodes: [
      { id: "e", type: "echo", output: "plain", by: { size: { s: { output: "colour {run.colour}" } } } },
      { id: "g", type: "echo", output: "u {run.colour}" },
    ],
  }));
  const around = at.file("around-seeded.json", {
    name: "around-seeded",
    params: { size: { kind: "tune", domain: ["s", "l"], default: "s" } },
    include: [{ as: "sub", use: "sub-seeded", seeds: { colour: "blue" } }],
    nodes: [{ id: "own", type: "echo", output: "own" }],
  });
  const run = String((await at.ok("run", around)).run);
  const { view } = await at.ok("wait", run, "--detail");
  assert.equal(stepOf(view, "sub__e")?.["output"], "colour blue");
  assert.equal(stepOf(view, "sub__g")?.["output"], "u blue");
  // A pin of the graph around that only served that text is then refused as never referenced.
  const pinned = at.file("pinned-seeded.json", {
    name: "pinned-seeded",
    params: { size: { kind: "tune", domain: ["s", "l"], default: "s" }, colour: { kind: "pin" } },
    include: [{ as: "sub", use: "sub-seeded", seeds: { colour: "blue" } }],
    nodes: [{ id: "own", type: "echo", output: "own" }],
  });
  const unused = await at.weef("run", pinned, "--values", '{"colour":"red"}', "--dry-run");
  assert.equal(unused.code, 2, JSON.stringify(unused.out));
  assert.match(unused.out.refused.error, /declared slot\(s\) \['colour'\] never referenced/u);
});

test("a profile reference on a host without profiles is refused as the text is written", async () => {
  const at = box({ "*": { says: { ok: true } } }, { harnesses: { standin: { module: standin }, values: { module: join(import.meta.dirname, "support/values-adapter.ts") } } });
  const file = at.file("ref-none.json", { name: "ref-none", nodes: [{ id: "a", type: "agent", goal: "do", profile: "{run.who}" }] });
  await at.ok("save", "ref-none", file, "--on", "values");
  const refused = [
    ["run", await at.weef("run", "--from", "ref-none", "--on", "standin", "--dry-run")],
    ["validate", await at.weef("validate", "--from", "ref-none", "--on", "standin")],
    ["save", await at.weef("save", "ref-none-two", file, "--on", "standin")],
  ] as const;
  for (const [verb, { code, out }] of refused) {
    assert.equal(code, 2, `${verb}: ${JSON.stringify(out)}`);
    assert.equal(out.refused.errorType, "graph_invalid", `${verb}: ${JSON.stringify(out)}`);
    assert.match(out.refused.error, /profile '\{run\.who\}' cannot be used: this host has \[\]/u, verb);
  }
  const one = await at.ok("library", "ref-none", "--check", "--on", "standin");
  assert.equal(one.check.ok, false, JSON.stringify(one));
  assert.match(one.check.error, /profile '\{run\.who\}' cannot be used: this host has \[\]/u);
  const all = await at.ok("library", "--check", "--on", "standin");
  const card = all.library.find((entry: { readonly name: string }) => entry.name === "ref-none");
  assert.equal(card.check.ok, false, JSON.stringify(card));
  assert.match(card.check.error, /profile '\{run\.who\}' cannot be used: this host has \[\]/u);
});

test("what a value says is data: a question with `{run.*}` in it starts, and is what the step gets", async () => {
  const at = atWith();
  const asked = 'why does {run.*} fail, and {run.y}, and "{run."?\n{x} }{';
  const size = { kind: "tune", domain: ["s", "l"], default: "s" };
  const graphs = {
    plain: { nodes: [{ id: "e", type: "echo", output: "asked: {run.q}" }, { id: "a", type: "agent", goal: "Answer {run.q}" }] },
    contract: { run_context: { required: ["q"] }, nodes: [{ id: "e", type: "echo", output: "asked: {run.q}" }, { id: "g", type: "gate", question: "{run.q}", options: ["{run.q}", "no"] }] },
    byCase: { params: { q: { kind: "pin" }, size }, nodes: [{ id: "e", type: "echo", output: "none", by: { size: { s: { output: "asked: {run.q}" } } } }, { id: "a", type: "agent", goal: "none", by: { size: { s: { context: "{run.q}" } } } }] },
  };
  for (const [key, graph] of Object.entries(graphs)) {
    const name = key.toLowerCase();
    await at.ok("save", name, at.file(`${name}.json`, { name, ...graph }));
    const { run } = await at.ok("run", "--from", name, "--values", JSON.stringify({ q: asked }));
    const { view } = await at.ok("wait", String(run), "--detail");
    assert.equal(stepOf(view, "e")?.["output"], `asked: ${asked}`, name);
  }
  // The same text written by the author is his mistake, wherever he wrote it and whatever the values are.
  for (const nodes of [
    [{ id: "a", type: "agent", goal: "why {run.*}? {run.q}" }],
    [{ id: "a", type: "agent", goal: "{run.q}", by: { size: { s: { goal: "why {run.*}?" } } } }],
  ]) {
    const { code, out } = await at.weef("run", at.file("wrong.json", { name: "wrong", params: { q: { kind: "pin" }, size }, nodes: [...nodes, { id: "z", type: "agent", goal: "{run.q} {run.size}" }] }), "--values", '{"q":"v"}', "--dry-run");
    assert.equal(code, 2, JSON.stringify(out));
    assert.match(out.refused.error, /\{run\.\*\}|'\*'/u);
  }
});

test("a default_option is filled as the options are, and judged against the filled ones", async () => {
  const at = atWith();
  const gate = { question: "Ship {run.v}?", options: ["ship {run.v}", "no"], default_option: "ship {run.v}", hold_timeout: 1 };
  const size = { kind: "tune", domain: ["s", "l"], default: "s" };
  await at.ok("save", "defaulted", at.file("defaulted.json", { name: "defaulted", params: { v: { kind: "pin" }, size }, nodes: [{ id: "g", type: "gate", question: "Go?", by: { size: { s: gate } } }] }));
  const around = at.file("around-defaulted.json", { name: "around-defaulted", include: [{ as: "sub", use: "defaulted", seeds: { v: "9" } }], params: { size }, nodes: [{ id: "own", type: "echo", output: "own" }] });
  for (const [id, ...args] of [["g", "--from", "defaulted", "--values", '{"v":"9"}'], ["sub__g", around]] as const) {
    const run = String((await at.ok("run", ...args)).run);
    const { view } = await at.ok("wait", run, "--detail");
    assert.deepEqual(stepOf(view, id)?.["options"], ["ship 9", "no"]);
    const over = await until(() => at.ok("status", run, "--detail"), ({ state }) => state === "over");
    assert.equal((stepOf(over.view, id)?.["output"] as { readonly answer?: string } | undefined)?.answer, "ship 9");
  }

  // One that is an option only with the value in place is known to be one, or to be none, once the value is there.
  await at.ok("save", "nine", at.file("nine.json", { name: "nine", run_context: { defaults: { v: "9" } }, nodes: [{ id: "g", type: "gate", ...gate, default_option: "ship 9" }] }));
  await at.ok("run", "--from", "nine", "--dry-run");
  const other = await at.weef("run", "--from", "nine", "--values", '{"v":"8"}', "--dry-run");
  assert.equal(other.code, 2, JSON.stringify(other.out));
  assert.match(other.out.refused.error, /node g: default_option: default_option "ship 9" must be one of the gate's options/u);
  // A graph file leaves its options as they are written, so they are what it is judged by.
  const file = await at.weef("validate", at.file("nine-file.json", { name: "nine-file", nodes: [{ id: "g", type: "gate", ...gate, default_option: "ship 9" }] }));
  assert.match(file.out.refused.error, /default_option "ship 9" must be one of the gate's options/u);
});

test("a check that nobody gave values to judges what is known, and names no value that it made up", async () => {
  const at = box({ "*": { says: { ok: true } } }, { harnesses: { values: { module: join(import.meta.dirname, "support/values-adapter.ts") } } });
  const size = { kind: "tune", domain: ["s", "l"], default: "s" };
  const wait = (...argv: readonly string[]): object => ({ every_s: 1, timeout_s: 9, until_argv: argv });
  const gate = (fields: object): object => ({ id: "g", type: "gate", ...fields });
  // Each of these starts with the right values, so a check has nothing against it.
  for (const [name, graph, values] of [
    ["program", { nodes: [gate({ wait: wait("{run.prog}", "-f", "x") })] }, { prog: "/bin/ls" }],
    ["case", { params: { prog: { kind: "pin" }, size }, nodes: [gate({ by: { size: { s: { wait: wait("{run.prog}", "-f", "x") } } } })] }, { prog: "/bin/ls" }],
    ["script", { nodes: [gate({ wait: wait("/bin/sh", "{run.script}") })] }, { script: "/bin/sh" }],
    ["below", { nodes: [gate({ wait: wait("/bin/{run.name}", "-f", "x") })] }, { name: "ls" }],
    ["folder", { nodes: [gate({ wait: wait("/bin/sh", "{run.dir}/ls") })] }, { dir: "/bin" }],
    ["default", { nodes: [gate({ question: "Go?", options: ["{run.one}", "no"], default_option: "{run.other}", hold_timeout: 9 })] }, { one: "v", other: "v" }],
    ["unneeded", { params: { x: { kind: "pin" }, size }, nodes: [{ id: "a", type: "agent", goal: "do", by: { size: { l: { goal: "do {run.x}" } } } }] }, { size: "l", x: "v" }],
    ["close", { params: { id: { kind: "tune", domain: ["two words", "b-1"] } }, nodes: [{ id: "a", type: "agent", goal: "do", bead_close: { store: "/s", id: "{run.id}" } }] }, { id: "b-1" }],
  ] as const) {
    assert.deepEqual((await at.ok("save", name, at.file(`${name}.json`, { name, ...graph }))).warnings ?? [], [], name);
    assert.deepEqual((await at.ok("validate", "--from", name)).warnings, [], name);
    assert.deepEqual((await at.ok("library", name, "--check")).check, { ok: true }, name);
    await at.ok("run", "--from", name, "--values", JSON.stringify(values), "--dry-run");
  }

  // What is wrong whatever the value is stays refused, as it is written.
  const wrong = await at.weef("save", "wrong", at.file("wrong.json", { name: "wrong", nodes: [gate({ wait: wait("nowhere-to-be-found", "{run.x}") })] }));
  assert.equal(wrong.code, 2, JSON.stringify(wrong.out));
  assert.match(wrong.out.refused.error, /argv\[0\] "nowhere-to-be-found" is not resident/u);
  // So is a path that its author began or ended wrong, by all three.
  mkdirSync(join(at.home, "library"), { recursive: true });
  for (const [text, says, root] of [["scripts/{run.x}.sh", "script operand must be an absolute"], ["/opt/cache/{run.x}", "folder 'cache' on the path"], ["/home/x/{run.x}", "outside the stable install roots"], ["{run.x}/scratch/x.sh", "folder 'scratch' on the path"], ["/opt/$NAME/{run.x}", "not a literal path"],
    ["scripts/{run.x}", "script operand must be an absolute", "scripts"], ["/opt/cache/{run.x}", "folder 'cache' on the path", "/opt/cache"]] as const) {
    // With a `root` the path begins with a default.
    const graph = { name: "path", ...(root === undefined ? {} : { run_context: { required: ["x"], defaults: { root } } }), nodes: [gate({ wait: wait("/bin/sh", root === undefined ? text : text.replace(root, "{run.root}")) })] };
    writeFileSync(join(at.home, "library", "path.json"), JSON.stringify(graph));
    const { out: saved } = await at.weef("save", "other", at.file("path.json", graph));
    const { out: from } = await at.weef("validate", "--from", "path");
    const { check } = await at.ok("library", "path", "--check");
    for (const error of [saved.refused?.error, from.refused?.error, check.error] as const) assert.ok(String(error).includes(`argv[1] ${JSON.stringify(text)} is not resident`) && String(error).includes(says), `${text}: ${String(error)}`);
  }
  // And a launch judges the value that it was given.
  const given = await at.weef("run", "--from", "program", "--values", '{"prog":"nowhere-to-be-found"}', "--dry-run");
  assert.match(given.out.refused.error, /argv\[0\] "nowhere-to-be-found" is not resident/u);
});

test("save keeps a graph that only its present choice makes wrong, also where that shows beside a `{run.KEY}` or once the values are in place", async () => {
  const at = atWith();
  const params = { size: { kind: "tune", domain: ["l", "s"], default: "l" }, root: { kind: "tune", domain: ["/opt/cache"], default: "/opt/cache" }, n: { kind: "pin" } };
  const starts = (path: string): object => ({ wait: { every_s: 1, timeout_s: 9, until_argv: [path] } });
  const asks = { question: "Go?", options: ["ship", "stop"], default_option: "ship", hold_timeout: 9 };
  for (const [name, step, chosen, says] of [
    ["cached", starts("/bin/ls"), starts("/opt/cache/{run.size}"), /argv\[0\] .{1,3}\/opt\/cache\/\{run\.size\}.{1,3} is not resident/u],
    ["brought", starts("/bin/ls"), starts("{run.root}/{run.n}"), /argv\[0\] .{1,3}\/opt\/cache\/\{run\.n\}.{1,3} is not resident/u],
    ["offered", asks, { options: ["ship {run.size}", "stop"] }, /default_option .{1,3}ship.{1,3} must be one of the gate's options/u],
  ] as const) {
    const nodes = [{ id: "e", type: "echo", output: "{run.n} in {run.root}" }, { id: "g", type: "gate", ...step, by: { size: { l: chosen } } }];
    const { warnings } = await at.ok("save", name, at.file(`${name}.json`, { name, params, nodes }));
    assert.equal(warnings.length, 1, JSON.stringify(warnings));
    assert.match(warnings[0], /^a launch of it is refused here: /u);
    const from = await at.weef("validate", "--from", name);
    assert.equal(from.code, 2, JSON.stringify(from.out));
    for (const error of [warnings[0], from.out.refused.error, (await at.ok("library", name, "--check")).check.error]) assert.match(String(error), says);
    await at.ok("run", "--from", name, "--values", '{"size":"s","n":"x"}', "--dry-run");
  }
});

test("a graph file says where a `{run.KEY}` stays in an option, a default or an echo output, and a saved graph only where it fills none", async () => {
  const at = atWith();
  await at.ok("save", "inner", at.file("inner.json", { name: "inner", nodes: [{ id: "e", type: "echo", output: "inner {run.v}" }] }));
  const nodes = [
    { id: "ask", type: "gate", question: "Ship {run.v}?", options: ["ship {run.v}", "hold", "{run.v} or {run.w}"], default_option: "ship {run.v}", hold_timeout: 9 },
    { id: "own", type: "echo", output: "own {run.v}" },
    { id: "deep", type: "echo", output: { said: ["{run.v}"] } },
    { id: "plain", type: "echo", output: "nothing" },
  ];
  const way = "only a saved graph has such a place filled, so save this graph and start the saved one, or write the value in";
  const deep = "graph: run_ref: a {run.KEY} stays as it is written in deep.output ({run.v}): an output is filled only where it is one text, so write the value in";
  const kept = [`graph: run_ref: a {run.KEY} stays as it is written in ask.options[0] ({run.v}), ask.options[2] ({run.v}, {run.w}), ask.default_option ({run.v}), own.output ({run.v}): ${way}`, deep];
  for (const [name, more] of [["lone", {}], ["around", { include: [{ as: "sub", use: "inner" }] }]] as const) {
    const file = at.file(`${name}.json`, { name, ...more, nodes });
    assert.deepEqual((await at.ok("validate", file)).warnings, kept, name);
    assert.deepEqual((await at.ok("run", file, "--values", '{"v":"9","w":"8"}', "--dry-run")).warnings, kept, name);
    assert.deepEqual((await at.ok("run", file, "--values", '{"v":"9","w":"8"}')).warnings, kept, name);
    // Saved, it has its places filled, and what it says of them is true.
    assert.deepEqual((await at.ok("save", name, file)).warnings, [deep], name);
    assert.deepEqual((await at.ok("run", "--from", name, "--values", '{"v":"9","w":"8"}')).warnings, [deep], name);
  }

  // A graph with many of them gets one line that an agent can pay for: the first ones, and how many there are beside.
  const many = Array.from({ length: 300 }, (_, i) => ({ id: `says_${String(i)}`, type: "echo", output: "{run.v}" }));
  const { warnings } = await at.ok("validate", at.file("many.json", { name: "many", nodes: [agent("a"), ...many] }));
  assert.equal(warnings.length, 1, JSON.stringify(warnings));
  assert.match(warnings[0], /in says_0\.output \(\{run\.v\}\), says_1\.output .*, says_29\.output \(\{run\.v\}\) and 270 more: only a saved graph/u);
  assert.ok(warnings[0].length < 2048, String(warnings[0].length));
});

test("a `when` that compares with a `{run.KEY}` is warned of wherever the graph is judged, and the way out that it names works", async () => {
  const at = atWith();
  const graph = (when: string): object => ({ name: "asks", nodes: [
    { id: "ask", type: "gate", question: "Ship?", options: ["ship {run.v}", "hold"] },
    agent("go", { after: ["ask"], when, skip_ok: true }),
  ] });
  const kept = "graph: run_ref: a {run.KEY} stays as it is written in go.when ({run.v}): no graph fills a `when`. In a saved graph an option or a text output that it compares with has the value in it, so the two are never equal: "
    + "compare with an option that has no value in it, or write the value in";
  const values = ["--values", '{"v":"9"}'];
  const file = at.file("asks.json", graph("out.ask.answer == 'ship {run.v}'"));
  // As a file it is met. Whoever follows the advice at the options reads in the same reply what becomes of the `when`.
  for (const args of [["validate", file], ["run", file, ...values, "--dry-run"]]) {
    const { warnings } = await at.ok(...args);
    assert.equal(warnings[0], kept);
    assert.match(warnings[1], /in ask\.options\[0\] \(\{run\.v\}\): .* save this graph/u);
  }
  assert.deepEqual((await at.ok("save", "asks", file)).warnings, [kept]);
  for (const args of [["validate", "--from", "asks"], ["run", "--from", "asks", ...values, "--dry-run"]]) assert.deepEqual((await at.ok(...args)).warnings, [kept]);
  assert.deepEqual((await at.ok("library", "asks", "--check")).check, { ok: true, warnings: [kept] });

  assert.equal((await at.ok("save", "asks", at.file("other.json", graph("out.ask.answer != 'hold'")))).warnings, undefined);
  const run = String((await at.ok("run", "--from", "asks", ...values)).run);
  await at.ok("wait", run);
  await at.ok("release", run, "ask", "ship 9");
  const { view } = await at.ok("wait", run, "--detail");
  assert.equal(stepOf(view, "go")?.["state"], "done", JSON.stringify(view));
});

test("a default that holds the `{run.KEY}` of a key without a value is refused where none may stand, by a check as by the start", async () => {
  const at = box({ "*": { says: { ok: true } } }, { harnesses: { values: { module: join(import.meta.dirname, "support/values-adapter.ts") } } });
  const contract = { run_context: { required: ["dir"], defaults: { report: "{run.dir}/report.md" } } };
  const wait = (...argv: readonly string[]): object => ({ every_s: 1, timeout_s: 9, until_argv: argv });
  const gate = (fields: object): object => ({ id: "g", type: "gate", ...fields });
  const writes = (more: object = {}): object => agent("w", { goal: "write into {run.dir}", ...more });
  const dir = '{"dir":"/tmp/d"}';
  const verbs = (name: string): readonly (readonly string[])[] => [["validate", "--from", name], ["run", "--from", name, "--values", dir, "--dry-run"]];
  mkdirSync(join(at.home, "library"), { recursive: true });
  for (const [name, nodes, better, says] of [
    ["argument", [writes(), gate({ wait: wait("/bin/ls", "-d", "{run.report}") })], "/tmp/r", /node 'g' wait\.until_argv\[2\] still references \{run\.dir\}/u],
    ["beside", [writes(), gate({ wait: wait("/bin/ls", "{run.dir}/report.md", "{run.report}") })], "/tmp/r", /node 'g' wait\.until_argv\[2\] still references \{run\.dir\}/u],
    ["mixed", [writes(), gate({ wait: wait("/bin/ls", "{run.dir}{run.report}") })], "/r", /node 'g' wait\.until_argv\[1\] still references \{run\.dir\}/u],
    ["program", [writes(), gate({ wait: wait("{run.report}") })], "/bin/ls", /node 'g' wait\.until_argv\[0\] still references \{run\.dir\}/u],
    ["profile", [writes({ profile: "{run.report}" })], "reviewer", /profile '\{run\.dir\}\/report\.md' cannot be used/u],
    ["close", [writes({ bead_close: { store: "/s", id: "{run.report}" } })], "b-1", /bead_close\.id references \{run\.dir\}/u],
    ["option", [writes(), gate({ question: "Go?", options: ["yes", "no"], default_option: "{run.report}", hold_timeout: 9 })], "yes", /default_option "\{run\.dir\}\/report\.md" must be one of the gate's options/u],
  ] as const) {
    const graph = { name, ...contract, nodes };
    const saved = await at.weef("save", name, at.file(`${name}.json`, graph));
    // A graph that is valid and that no launch takes as it is stands in the library, with the reason.
    if (saved.code === 0) assert.match(saved.out.warnings[0], new RegExp(`^a launch of it is refused here: .*${says.source}`, "u"), name);
    else {
      assert.match(saved.out.refused.error, says, name);
      writeFileSync(join(at.home, "library", `${name}.json`), JSON.stringify(graph));
    }
    assert.equal(saved.code === 0, ["argument", "beside", "mixed", "program"].includes(name), name);
    for (const args of verbs(name)) {
      const { code, out } = await at.weef(...args);
      assert.equal(code, 2, `${args.join(" ")}: ${JSON.stringify(out)}`);
      assert.match(out.refused.error, says, args.join(" "));
    }
    const { check } = await at.ok("library", name, "--check");
    assert.equal(check.ok, false, name);
    assert.match(check.error, says, name);
    await at.ok("run", "--from", name, "--values", JSON.stringify({ dir: "/tmp/d", report: better }), "--dry-run");
  }

  // Where the same text only waits for its value, and in a goal, which may say anything, a check has nothing against it.
  await at.ok("save", "waits", at.file("waits.json", { name: "waits", ...contract, nodes: [writes({ context: "{run.report}" }), gate({ wait: wait("/bin/ls", "{run.dir}/report.md") })] }));
  for (const args of verbs("waits")) assert.deepEqual((await at.ok(...args)).warnings, []);
});
