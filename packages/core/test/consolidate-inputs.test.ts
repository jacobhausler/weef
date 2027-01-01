import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject } from "../src/grammar/types.ts";
import { hostEnv, validate } from "../src/index.ts";
import { simulate, typedGraph } from "./support/simulate.ts";

type WarnRow = { readonly node: unknown; readonly field: string; readonly msg: string };

const fan: JsonObject = {
  id: "w", type: "agent", goal: "work {item}",
  fanout: { goal: "do {item}", items: ["a", "b"], quorum_mode: "all" },
};
const sum = (extra: JsonObject = {}): JsonObject => ({
  id: "sum", type: "agent", goal: "sum the items", after: ["w"], consolidate: { from: "w", batch: 1 }, ...extra,
});

function door(nodes: readonly JsonObject[]): readonly (string | WarnRow)[] {
  const result = validate({ name: "c2", nodes }, hostEnv());
  assert.equal(result.ok, true, result.ok ? "" : JSON.stringify(result.errors));
  return result.ok ? result.warnings : [];
}
const inputWarns = (nodes: readonly JsonObject[]): readonly WarnRow[] =>
  door(nodes).flatMap((w): WarnRow[] => typeof w !== "string" && w.field === "inputs" ? [w] : []);

test("a consolidate step that lists its fan-out under inputs is warned, with the cure", () => {
  const rows = inputWarns([fan, sum({ inputs: ["w"] })]);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0]?.node, "sum");
  const msg = rows[0]?.msg ?? "";
  for (const said of ["'sum'", "'w'", "inputs", "nothing taken in", "leave 'w' out of inputs"]) {
    assert.ok(msg.includes(said), `${said} missing from: ${msg}`);
  }
});

test("an input on a step that waits on the fan-out is warned the same way", () => {
  const tail: JsonObject = { id: "tail", type: "agent", goal: "g", after: ["w"] };
  const rows = inputWarns([fan, tail, sum({ after: ["w", "tail"], inputs: ["tail.detail"] })]);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0]?.node, "sum");
  const msg = rows[0]?.msg ?? "";
  assert.ok(msg.includes("'tail.detail'"), msg);
  assert.ok(msg.includes("leave 'tail' out of inputs"), msg);
});

test("inputs from before the fan-out, and one beside it the door cannot place, are silent", () => {
  const before: JsonObject = { id: "a", type: "agent", goal: "gather" };
  assert.deepEqual(inputWarns([before, { ...fan, after: ["a"] }, sum({ inputs: ["a"] })]), []);
  const beside: JsonObject = { id: "p", type: "agent", goal: "side work" };
  assert.deepEqual(inputWarns([fan, beside, sum({ after: ["w", "p"], inputs: ["p"] })]), []);
});

test("the warned graph fails the consolidate step and says its inputs could not be read; the cured graph consolidates every item", () => {
  const run = (extra: JsonObject) => {
    const { graph, wire } = typedGraph({ name: "c2", nodes: [fan, sum(extra)], result: "sum" });
    const { trace } = simulate({
      name: "c2", graph, wire, trace: {},
      script: {
        node_timeout: 60, concurrency: 4, item_concurrency: 8,
        agents: { "w#0": { answer: { n: 1 } }, "w#1": { answer: { n: 2 } }, sum: { answer: { n: 3 } } },
      },
    });
    const rows = trace["nodes"] as Record<string, JsonObject>;
    const step = rows["sum"] ?? {};
    return { verdict: trace["verdict"], status: step["status"], errorClass: step["error_class"], error: step["error"], output: step["output"] as JsonObject };
  };
  const broken = run({ inputs: ["w"] });
  assert.deepEqual([broken.verdict, broken.status, broken.errorClass, broken.error],
    ["failed", "failed", "precondition", "no item was taken in: inputs: w not resolvable"]);
  assert.deepEqual(
    [broken.output["batches"], broken.output["consolidated"], broken.output["missing"], broken.output["verdict"]],
    [[], 0, [0, 1], "consolidated_partial"],
  );
  const cured = run({});
  assert.deepEqual([cured.verdict, cured.status], ["done", "done"]);
  assert.deepEqual([cured.output["consolidated"], cured.output["missing"], cured.output["verdict"]], [2, [], "consolidated"]);
});

test("a consolidate step whose input is still at work when its fan-out begins fails, and names its inputs", () => {
  const ctx: JsonObject = { id: "ctx", type: "agent", goal: "gather rules" };
  const fold: JsonObject = { id: "sum", type: "agent", goal: "fold", after: ["w", "ctx"], consolidate: { from: "w", batch: 1 }, inputs: ["ctx.rules"] };
  const { graph, wire } = typedGraph({ name: "c3", nodes: [fan, ctx, fold], result: "sum" });
  const { trace } = simulate({
    name: "c3", graph, wire, trace: {},
    script: {
      node_timeout: 60, concurrency: 4, item_concurrency: 8,
      agents: { "w#0": { answer: { n: 1 } }, "w#1": { answer: { n: 2 } }, ctx: { answer: { n: 3 }, sleep_after: 30_000 }, "sum": { answer: { n: 4 } } },
    },
  });
  const step = ((trace["nodes"] as Record<string, JsonObject>)["sum"] ?? {});
  assert.deepEqual([trace["verdict"], step["status"], step["error_class"], step["error"]],
    ["failed", "failed", "precondition", "no item was taken in: inputs: ctx.rules not resolvable"]);
});
