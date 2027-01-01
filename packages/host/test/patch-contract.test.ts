// The graph that a run keeps has its values written in, so a contract that asked for them has nothing left to ask for.
import assert from "node:assert/strict";
import test from "node:test";
import { box } from "./support/box.ts";

const GATE = { id: "g", type: "gate", question: "Go?", options: ["yes"] };
const at0 = () => box({ "*": { says: { ok: true } } });
type Box = ReturnType<typeof at0>;

/** A run that waits at its gate, from a graph file with a contract. */
const started = async (at: Box, contract: object, goal: string, values?: object): Promise<string> => String((await at.ok("run",
  at.file("c.json", { name: "c", run_context: contract, nodes: [GATE, { id: "a", type: "agent", goal, after: ["g"] }, { id: "b", type: "agent", goal: "tell", after: ["a"] }] }),
  ...(values === undefined ? [] : ["--values", JSON.stringify(values)]))).run);

/** What each agent was asked, once the gate is open and the run is over. */
async function asked(at: Box, run: string): Promise<Readonly<Record<string, string>>> {
  await at.ok("release", run, "g", "yes");
  assert.equal((await at.ok("wait", run)).status, "done");
  return Object.fromEntries(at.calls().map(({ key, prompt }) => [key.slice(0, key.indexOf("#")), prompt]));
}

test("a run whose graph asked for a value takes a patch of any step, and one of its name", async () => {
  const at = at0();
  const run = await started(at, { required: ["who"], defaults: { tone: "warm" } }, "greet {run.who} {run.tone}", { who: "Ann" });
  await at.ok("amend", run, "--patch", '{"name":"other"}');
  await at.ok("amend", run, "--patch", '{"nodes":{"b":{"goal":"tell {run.who} in a {run.tone} voice"}}}');
  const prompts = await asked(at, run);
  assert.match(prompts["a"] ?? "", /greet Ann warm/u);
  assert.match(prompts["b"] ?? "", /tell Ann in a warm voice/u);
});

test("a patch with a key that the run has no value for is refused by the name of that key", async () => {
  const at = at0();
  const run = await started(at, { required: ["who"] }, "greet {run.who}", { who: "Ann" });
  const { code, out } = await at.weef("amend", run, "--patch", '{"nodes":{"b":{"goal":"tell {run.nobody}"}}}');
  assert.equal(code, 2);
  assert.match(out.refused.error, /nobody/u);
  assert.doesNotMatch(out.refused.error, /'who'/u);
  await at.ok("stop", run);
});

test("the graph of a run that was given its values can be saved, and runs without them", async () => {
  const at = at0();
  const run = await started(at, { required: ["who"] }, "greet {run.who}", { who: "Ann" });
  await at.ok("stop", run);
  const saved = await at.ok("save", "kept", "--run", run);
  assert.deepEqual(saved.warnings, ["the graph has the values of that run in it: who"]);
  const again = String((await at.ok("run", "--from", "kept")).run);
  assert.match((await asked(at, again))["a"] ?? "", /greet Ann/u);
});

test("a patch goes on from the one before it, and a run with a default that no text uses any more can be saved and started", async () => {
  const at = at0();
  const run = await started(at, { required: ["who"], defaults: { tone: "warm" } }, "greet {run.who} {run.tone}", { who: "Ann" });
  await at.ok("amend", run, "--patch", '{"nodes":{"a":{"goal":"greet {run.who}"}}}');
  await at.ok("amend", run, "--patch", '{"nodes":{"b":{"goal":"tell {run.who}"}}}');
  await at.ok("save", "kept", "--run", run);
  const prompts = await asked(at, run);
  assert.match(prompts["a"] ?? "", /greet Ann(?! warm)/u);
  assert.match(prompts["b"] ?? "", /tell Ann/u);
  const again = String((await at.ok("run", "--from", "kept")).run);
  assert.match((await asked(at, again))["b"] ?? "", /tell Ann/u);
});

test("a run of a saved graph with `params` takes a patch, and can be saved and started without them", async () => {
  const at = at0();
  const graph = at.file("p.json", { name: "p", params: { WHO: { kind: "pin" }, TONE: { kind: "tune", domain: ["warm", "dry"], default: "warm" } },
    nodes: [GATE, { id: "a", type: "agent", goal: "greet {run.WHO} {run.TONE}", after: ["g"] }, { id: "b", type: "agent", goal: "tell", after: ["a"] }] });
  await at.ok("save", "typed", graph);
  const run = String((await at.ok("run", "--from", "typed", "--values", '{"WHO":"Ann"}')).run);
  await at.ok("amend", run, "--patch", '{"nodes":{"b":{"goal":"tell it"}}}');
  await at.ok("save", "kept", "--run", run);
  assert.match((await asked(at, run))["b"] ?? "", /tell it/u);
  const again = String((await at.ok("run", "--from", "kept")).run);
  assert.match((await asked(at, again))["a"] ?? "", /greet Ann warm/u);
});
