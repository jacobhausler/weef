import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject, JsonValue } from "../src/grammar/types.ts";
import { simulate, typedGraph, type Script, type TapeEntry } from "./support/simulate.ts";

type Row = Readonly<Record<string, JsonValue>>;

const agent = (id: string, more: JsonObject = {}): JsonObject =>
  ({ id, type: "agent", goal: `do ${id}`, retry: { bounded: 0, transient: 0 }, ...more });
const fan = (items: readonly string[], more: JsonObject = {}): JsonObject =>
  agent("fan", { goal: "do {item}", fanout: { goal: "do {item}", items: [...items], quorum_mode: "all", ...more } });
const fold = (more: JsonObject = {}): JsonObject => agent("fold", { after: ["fan"], consolidate: { from: "fan", batch: 2 }, ...more });
const says = (answer: JsonValue, extra: TapeEntry = {}): TapeEntry => ({ answer, ...extra });

function play(nodes: readonly JsonObject[], agents: Readonly<Record<string, TapeEntry>>, script: Script = {}) {
  const { graph, wire } = typedGraph({ name: "outcome", nodes: [...nodes] });
  const { trace, records } = simulate({
    name: "outcome", graph, wire, trace: {},
    script: { node_timeout: 60, concurrency: 4, item_concurrency: 8, agents, ...script },
  });
  const rows = trace["nodes"] as Record<string, Row>;
  return { verdict: trace["verdict"], closer: trace["runner_exit"], rows, records };
}

test("ten items, default quorum, nothing fails: the cancelled item is missing and the step stays done", () => {
  const agents: Record<string, TapeEntry> = {};
  for (let at = 0; at < 6; at += 1) agents[`fan#${String(at)}`] = says({ at }, { sleep_before: 0 });
  for (let at = 6; at < 10; at += 1) agents[`fan#${String(at)}`] = says({ at }, { sleep_before: 5 });
  const got = play([
    agent("fan", { goal: "do {item}", fanout: { goal: "do {item}", items: Array.from({ length: 10 }, (_v, at) => `i${String(at)}`) } }),
    fold(), agent("next", { after: ["fold"] }),
  ], { ...agents, fold: says({ folded: true }), next: says({ ok: true }) }, { concurrency: 12, item_concurrency: 9 });
  const tally = got.rows["fold"] ?? {};
  assert.deepEqual([tally["status"], (tally["output"] as Row)["consolidated"], (tally["output"] as Row)["missing"]], ["done", 9, [9]]);
  assert.deepEqual([got.rows["next"]?.["status"], got.verdict, got.closer], ["done", "done", "done"]);
});

test("a consolidate step whose only batch died is failed, and says what that died of", () => {
  const got = play([fan(["a", "b"]), fold()], { "fan#0": says({ i: 0 }), "fan#1": says({ i: 1 }), "fold#1": { exit: 1, stderr: "it broke" } });
  const tally = got.rows["fold"] ?? {};
  assert.deepEqual([tally["status"], tally["error_class"], tally["error"]],
    ["failed", "precondition", "no item was taken in: batch 1 failed (unknown): child exited rc=1: it broke"]);
  assert.deepEqual([(tally["output"] as Row)["consolidated"], (tally["output"] as Row)["missing"]], [0, [0, 1]]);
  assert.deepEqual([got.verdict, got.closer], ["failed", "blocked by failed fold"]);
});

test("a consolidate step that lost some answers is partial, names the missing, and blocks what may not start behind it", () => {
  const got = play([
    fan(["a", "b", "c"]), fold({ consolidate: { from: "fan", batch: 1 } }),
    agent("next", { after: ["fold"] }),
    agent("ok", { after: ["fold"], after_partial: true }),
  ], {
    "fan#0": says({ i: 0 }, { sleep_before: 0 }), "fan#1": says({ i: 1 }, { sleep_before: 1 }), "fan#2": says({ i: 2 }, { sleep_before: 2 }),
    "fold#1": says({ n: 1 }), "fold#2": { exit: 1 }, "fold#3": says({ n: 3 }), next: says({ n: 1 }), ok: says({ n: 1 }),
  });
  const tally = got.rows["fold"] ?? {};
  const record = got.records.get("fold" as never) as unknown as { status?: string; remaining?: JsonValue[] } | undefined;
  assert.deepEqual([tally["status"], (tally["output"] as Row)["consolidated"], (tally["output"] as Row)["missing"]], ["partial", 2, [1]]);
  assert.deepEqual([record?.status, record?.remaining], ["partial", [1]]);
  assert.deepEqual([got.rows["ok"]?.["status"], got.rows["next"]?.["status"], got.rows["next"]?.["error_class"], got.rows["next"]?.["error"]],
    ["done", "failed", "precondition", "blocked_by_partial_ancestor: fold"]);
});

test("a consolidate step whose inputs cannot be read fails, says so, and names every item missing", () => {
  const got = play([fan(["a", "b"]), fold({ inputs: ["fan"] })],
    { "fan#0": says({ i: 0 }), "fan#1": says({ i: 1 }), fold: says({ folded: true }) });
  const tally = got.rows["fold"] ?? {};
  assert.deepEqual([tally["status"], tally["error_class"], tally["error"]],
    ["failed", "precondition", "no item was taken in: inputs: fan not resolvable"]);
  assert.deepEqual([(tally["output"] as Row)["consolidated"], (tally["output"] as Row)["missing"]], [0, [0, 1]]);
});

test("a failed fan-out behind a consolidate step keeps main's source failure", () => {
  const got = play([fan(["a", "b"]), fold()], { "fan#0": { exit: 1 }, "fan#1": { exit: 1 } });
  const tally = got.rows["fold"] ?? {};
  assert.deepEqual([got.rows["fan"]?.["status"], tally["status"], tally["error_class"], tally["error"]],
    ["failed", "failed", "precondition", "consolidate source failed: fan-out fan failed"]);
  assert.deepEqual((tally["output"] as Row)["missing"], ["fan-out fan failed"]);
});

test("a consolidate step whose fan-out was skipped fails when another step before it ran, and is skipped when none did", () => {
  for (const runs of [true, false]) {
    const got = play([
      agent("route"), agent("late"),
      { ...fan(["a", "b"]), after: ["route"], when: "out.route.go == true", skip_ok: true },
      agent("ctx", { after: ["late"], when: "out.late.go == true", skip_ok: true }),
      fold({ after: ["fan", "ctx"] }),
    ], { route: says({ go: false }), late: says({ go: runs }, { sleep_before: 5 }), ctx: says({ rules: 1 }) });
    const tally = got.rows["fold"] ?? {};
    assert.deepEqual([got.rows["fan"]?.["status"], tally["status"], tally["error"], got.verdict],
      runs ? ["skipped", "failed", "consolidate source failed: fan-out fan skipped", "failed"] : ["skipped", "skipped", undefined, "done"]);
  }
});

test("a consolidate step whose fan-out lost an item but whose batches took every answer in stays done", () => {
  const got = play([fan(["a", "b", "c"]), fold()],
    { "fan#0": says({ i: 0 }), "fan#1": { exit: 1 }, "fan#2": says({ i: 2 }), fold: says({ folded: true }) });
  const tally = got.rows["fold"] ?? {};
  assert.deepEqual([got.rows["fan"]?.["status"], tally["status"], (tally["output"] as Row)["consolidated"], (tally["output"] as Row)["missing"]],
    ["done", "done", 2, [1]]);
});

test("on_fail: skip catches a consolidate step that took nothing in and keeps the tally beside the caught error", () => {
  const got = play([fan(["a", "b", "c"]), fold({ consolidate: { from: "fan", batch: 1 }, on_fail: "skip" })], {
    "fan#0": says({ i: 0 }, { sleep_before: 0 }), "fan#1": { exit: 1, sleep_before: 0 }, "fan#2": says({ i: 2 }, { sleep_before: 1 }),
    "fold#1": { exit: 1 }, "fold#2": { exit: 1 },
  });
  const tally = got.rows["fold"] ?? {};
  const out = (tally["output"] ?? {}) as Row;
  assert.deepEqual([tally["status"], out["consolidated"], out["missing"]], ["skipped", 0, [0, 1, 2]]);
  assert.deepEqual((out["batches"] as readonly Row[]).map((row) => [row["batch"], row["status"]]), [[1, "failed"], [2, "failed"]]);
  assert.ok(typeof out["caught_error"] === "string" && out["caught_error"].startsWith("no item was taken in: "), JSON.stringify(tally));
});

test("on_fail: skip on a consolidate step behind a failed fan-out keeps main's caught error alone", () => {
  const got = play([fan(["a", "b"]), fold({ on_fail: "skip" })], { "fan#0": { exit: 1 }, "fan#1": { exit: 1 } });
  const tally = got.rows["fold"] ?? {};
  const out = (tally["output"] ?? {}) as Row;
  assert.deepEqual([tally["status"], out["skipped"], out["caught_error"]],
    ["skipped", "on_fail", "consolidate source failed: fan-out fan failed"]);
  assert.deepEqual([out["missing"], out["batches"], out["consolidated"]], [undefined, undefined, undefined]);
});

test("a quorum-cancelled item is only named in missing; a dead batch beside it makes the step partial", () => {
  const agents: Record<string, TapeEntry> = {};
  for (let at = 0; at < 6; at += 1) agents[`fan#${String(at)}`] = says({ at }, { sleep_before: 0 });
  for (let at = 6; at < 10; at += 1) agents[`fan#${String(at)}`] = says({ at }, { sleep_before: 5 });
  for (let at = 1; at <= 9; at += 1) agents[`fold#${String(at)}`] = at <= 2 ? { exit: 1 } : says({ folded: at });
  const got = play([
    agent("fan", { goal: "do {item}", fanout: { goal: "do {item}", items: Array.from({ length: 10 }, (_v, at) => `i${String(at)}`) } }),
    fold({ consolidate: { from: "fan", batch: 1 } }),
  ], agents, { concurrency: 12, item_concurrency: 9 });
  const tally = got.rows["fold"] ?? {};
  const out = (tally["output"] ?? {}) as Row;
  assert.deepEqual([tally["status"], out["consolidated"], out["missing"]], ["partial", 7, [0, 1, 9]]);
});
