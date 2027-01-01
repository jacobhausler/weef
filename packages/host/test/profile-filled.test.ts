// A `{run.KEY}` in `profile` is filled before it is judged, for a graph file and for a saved graph; a literal one is judged.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { box } from "./support/box.ts";

const atWithValues = () => box({ "*": { says: { ok: true } } }, { harnesses: { values: { module: join(import.meta.dirname, "support/values-adapter.ts") } } });

const stored = (at: ReturnType<typeof box>, run: string): string => {
  const db = new DatabaseSync(join(at.home, "runs", run, "run.sqlite"));
  const document = String((db.prepare("SELECT document FROM run WHERE id = 1").get() as { readonly document: string }).document);
  db.close();
  return document;
};

test("a profile named from the run context is filled before it is judged, for a file and a saved graph", async () => {
  const at = atWithValues();
  const file = at.file("profile.json", {
    name: "review",
    run_context: { required: ["who"] },
    nodes: [{ id: "one", type: "agent", goal: "review", profile: "{run.who}" }],
  });

  const withValue = await at.weef("validate", file, "--values", '{"who":"reader"}');
  assert.equal(withValue.code, 0, JSON.stringify(withValue.out));
  const withoutValue = await at.weef("validate", file);
  assert.equal(withoutValue.code, 0, JSON.stringify(withoutValue.out));
  assert.match(JSON.stringify(withoutValue.out.warnings), /step 'one' was not judged by the harness/u);
  assert.doesNotMatch(JSON.stringify(withValue.out.warnings), /not judged/u);
  const ghost = await at.weef("validate", file, "--values", '{"who":"ghost"}');
  assert.equal(ghost.code, 2, JSON.stringify(ghost.out));
  assert.match(ghost.out.refused.error, /profile 'ghost' cannot be used/u);

  await at.ok("save", "profile", file);
  const checked = await at.weef("library", "profile", "--check");
  assert.equal(checked.code, 0, JSON.stringify(checked.out));
  assert.equal(checked.out.check.ok, true, JSON.stringify(checked.out));
  const started = await at.ok("run", "--from", "profile", "--values", '{"who":"reader"}');
  assert.equal((await at.ok("wait", started.run)).status, "done");
  const document = stored(at, String(started.run));
  assert.match(document, /"profile":"reader"/u);
  assert.doesNotMatch(document, /\{run\./u, "the stored run has an unfilled value");

  const bare = at.file("bare.json", { name: "bare", nodes: [{ id: "a", type: "agent", goal: "review", profile: "{run.who}" }] });
  const bareRun = await at.weef("run", bare);
  assert.equal(bareRun.code, 2, JSON.stringify(bareRun.out));
  assert.match(bareRun.out.refused.error, /profile '\{run\.who\}' cannot be used/u);
});

test("a literal unsupported profile is refused in a graph that also holds a reference", async () => {
  const at = atWithValues();
  const file = at.file("mixed.json", {
    name: "mixed",
    run_context: { required: ["who"] },
    nodes: [
      { id: "a", type: "agent", goal: "one", profile: "{run.who}" },
      { id: "b", type: "agent", goal: "two", profile: "ghost" },
    ],
  });
  const without = await at.weef("validate", file);
  assert.equal(without.code, 2, JSON.stringify(without.out));
  assert.match(without.out.refused.error, /profile 'ghost' cannot be used/u);
  assert.doesNotMatch(without.out.refused.error, /who/u, "the refusal lists the check's guess among the host's profiles");
  const named = at.file("named.json", {
    name: "named",
    run_context: { required: ["who"] },
    nodes: [{ id: "a", type: "agent", goal: "one", profile: "{run.who}" }, { id: "b", type: "agent", goal: "two", profile: "who" }],
  });
  const same = await at.weef("validate", named);
  assert.equal(same.code, 2, "a literal profile with the name of a run key was taken for the check's guess");
  assert.match(same.out.refused.error, /node b: profile: profile 'who' cannot be used/u);
});

test("a check without values does not judge the step whose profile it made up, in a `by` case too, and warns once for it", async () => {
  const at = atWithValues();
  const graph = (name: string, fallback: string) => at.file(`${name}.json`, {
    name,
    params: { size: { kind: "tune", domain: ["s", "l"], default: fallback }, who: { kind: "pin" } },
    nodes: [{ id: "a", type: "agent", goal: "one {run.who}", profile: "reader", by: { size: { l: { profile: "{run.who}" } } } }],
  });
  const checked = await at.weef("validate", graph("cases", "l"));
  assert.equal(checked.code, 0, JSON.stringify(checked.out));
  assert.deepEqual((checked.out.warnings as readonly string[]).filter((line) => line.includes("not judged by the harness")),
    ["step 'a' was not judged by the harness: nobody gave a value for its profile '{run.who}'"]);

  const unchosen = await at.weef("validate", graph("cases-other", "s"));
  assert.equal(unchosen.code, 0, JSON.stringify(unchosen.out));
  assert.doesNotMatch(JSON.stringify(unchosen.out.warnings), /not judged by the harness/u);

  const dropped = at.file("cases-dropped.json", {
    name: "cases-dropped",
    params: { size: { kind: "tune", domain: ["s", "l"], default: "s" }, who: { kind: "pin" } },
    nodes: [
      { id: "e", type: "echo", output: "ok" },
      { id: "b", type: "agent", goal: "two {run.who}" },
      { id: "a", type: "agent", goal: "one", profile: "{run.who}", where: { param: "size", in: ["l"] } },
    ],
  });
  const gone = await at.weef("validate", dropped);
  assert.equal(gone.code, 0, JSON.stringify(gone.out));
  assert.doesNotMatch(JSON.stringify(gone.out.warnings), /not judged by the harness/u);

  const repeated = at.file("cases-repeated.json", {
    name: "cases-repeated",
    params: { size: { kind: "tune", domain: ["s", "l"], default: "l" }, who: { kind: "pin" } },
    nodes: [{ id: "a", type: "agent", goal: "one", profile: "{run.who}", by: { size: { s: { profile: "{run.who}" }, l: { profile: "{run.who}" } } } }],
  });
  const once = await at.weef("validate", repeated);
  assert.equal(once.code, 0, JSON.stringify(once.out));
  assert.equal((JSON.stringify(once.out.warnings).match(/not judged by the harness/gu) ?? []).length, 1, JSON.stringify(once.out.warnings));
});

test("a ghost in a step where drops is not judged, and a key only bead_close reads counts as used", async () => {
  const at = atWithValues();
  const dropped = at.file("dropped.json", {
    name: "dropped",
    params: { size: { kind: "tune", domain: ["s", "l"], default: "s" } },
    nodes: [
      { id: "e", type: "echo", output: "ok" },
      { id: "a", type: "agent", goal: "work", retry: { transient: 0, bounded: 0 }, profile: "ghost", where: { param: "size", in: ["l"] } },
    ],
  });
  const started = await at.ok("run", dropped, "--values", '{"size":"s"}');
  assert.equal((await at.ok("wait", started.run)).status, "done");

  const required = at.file("required.json", {
    name: "required",
    run_context: { required: ["ticket"] },
    nodes: [{ id: "a", type: "agent", goal: "work", retry: { transient: 0, bounded: 0 }, bead_close: { store: "s", id: "{run.ticket}" } }],
  });
  const checked = await at.weef("validate", required);
  assert.equal(checked.code, 0, JSON.stringify(checked.out));
});

test("a bead_close named from the run context is filled for a graph file and a saved graph, and a dropped step asks for no value", async () => {
  const at = atWithValues();
  const file = at.file("close.json", {
    name: "close",
    params: { size: { kind: "tune", domain: ["s", "l"], default: "s" }, ticket: { kind: "pin" } },
    nodes: [
      { id: "e", type: "echo", output: "ok" },
      { id: "a", type: "agent", goal: "work", bead_close: { store: "s", id: "{run.ticket}" }, where: { param: "size", in: ["l"] } },
    ],
  });
  const dropped = await at.weef("run", file, "--values", '{"size":"s"}', "--dry-run");
  assert.equal(dropped.code, 0, JSON.stringify(dropped.out));
  const kept = await at.weef("run", file, "--values", '{"size":"l"}', "--dry-run");
  assert.equal(kept.code, 2, JSON.stringify(kept.out));
  assert.match(kept.out.refused.error, /ticket/u);

  const started = await at.ok("run", file, "--values", '{"size":"l","ticket":"w-1"}');
  assert.equal((await at.ok("wait", started.run)).status, "done");
  assert.match(stored(at, String(started.run)), /"bead_close":\{"store":"s","id":"w-1"\}/u);

  await at.ok("save", "close", file);
  const fromSaved = await at.ok("run", "--from", "close", "--values", '{"size":"l","ticket":"w-2"}');
  assert.equal((await at.ok("wait", fromSaved.run)).status, "done");
  assert.match(stored(at, String(fromSaved.run)), /"bead_close":\{"store":"s","id":"w-2"\}/u);

  const bad = at.file("close-bad.json", {
    name: "close-bad",
    nodes: [{ id: "a", type: "agent", goal: "work", retry: { transient: 0, bounded: 0 }, bead_close: { store: "s", id: "{run.t}" } }],
  });
  await at.ok("save", "close-bad", bad);
  const bySaved = await at.weef("run", "--from", "close-bad", "--values", '{"t":"a b"}');
  assert.equal(bySaved.code, 2, JSON.stringify(bySaved.out));
  assert.match(bySaved.out.refused.error, /bead_close\.id must contain no whitespace/u);
  const byFile = await at.weef("run", bad, "--values", '{"t":"a b"}');
  assert.equal(byFile.code, 2, JSON.stringify(byFile.out));
  assert.match(byFile.out.refused.error, /bead_close\.id must contain no whitespace/u);

  const bare = at.file("close-bare.json", {
    name: "close-bare",
    nodes: [{ id: "a", type: "agent", goal: "work", retry: { transient: 0, bounded: 0 }, bead_close: { store: "s", id: "{run.t}" } }],
  });
  const withoutValues = await at.weef("run", bare);
  assert.equal(withoutValues.code, 2, JSON.stringify(withoutValues.out));
  assert.match(withoutValues.out.refused.error, /bead_close\.id references \{run\.t\}/u);
  const checked = await at.weef("validate", bare);
  assert.equal(checked.code, 0, JSON.stringify(checked.out));
});
