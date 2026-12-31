// Validator fuzz: key order and re-serialization do not change the door's verdict.
import test from "node:test";
import assert from "node:assert/strict";
import { validate } from "../src/grammar/validate.ts";
import { DoorFault } from "../src/grammar/errors.ts";
import { corpusEnv } from "./recorded/corpus-env.ts";
import type { ValidateEnv } from "../src/grammar/env.ts";
import { rng, shrinkDoc } from "./support/gen.ts";
import type { JsonObject, JsonValue } from "../src/grammar/types.ts";

const DEEP = process.env["GAUNTLET_DEEP"] === "1";
const SEED = Number(process.env["GAUNTLET_SEED"] ?? "20261125") >>> 0;

// Junk documents built from the shapes the law branches on.
const ID_POOL = ["a", "b", "c", "d", "", "a/b", null, 1] as const;
const ANY: readonly JsonValue[] = [null, "", 0, 1, -1, true, false, [], [1], {}, { a: 1 }, "x"];
const TYPES = ["agent", "gate", "echo", "join", "", "AGENT", null, 1] as const;
const LISTS: readonly JsonValue[] = [[], ["a"], ["a", "b"], ["a", "ghost"], ["a", "a"], ["", "a"], [1], "a", null];
const ARGVS: readonly JsonValue[] = [["/usr/bin/python3", "-c", "raise SystemExit(0)"], ["/bin/sh", "-c", "exit 0"],
  ["/usr/bin/false", "--", "x"], ["/usr/bin/python3", "--version"], ["/usr/bin/python3", "-X", "foo", "s.py"],
  ["/usr/bin/python3", "-c"], ["/nope/x.sh"], ["python3"], ["~/s.sh"], ["/usr/bin/python3", "{run.SCRIPT}"],
  [""], "not-a-list", [], [1]];
const WAITS: readonly JsonValue[] = [{}, { wait_s: 1 }, { until_argv: ARGVS[0] ?? null }, { until_argv: ["/nope/x.sh"], every_s: 0 },
  { until_argv: ["/usr/bin/python3", "{run.SCRIPT}"] }, { until_argv: [], timeout_s: 99999 }, { nope: 1 },
  { wait_s: 1, check_timeout_s: 5 }, { until_argv: ARGVS[1] ?? null, check_timeout_s: 0 },
  "terminal", null, []];
const FANOUTS: readonly JsonValue[] = [{}, { items: [] }, { items: [{ goal: "x" }], goal: "do {item}" },
  { items_from: "a.out", goal: "x" }, { items_from: 1 }, { items_from: "" },
  { items: [1], quorum: 0, precheck_argv: ["/nope/x.sh"] },
  { items: ["a"], goal: "", ledger: [{ path: "x" }] },
  { items: [{ goal: "" }], goal: "g" }, "x", null];
const WHENS: readonly JsonValue[] = ["out.a.ok", "out.a.ok == 1", "out.z.ok", "out.a.ok and out.b.ok == 2", "1 == 1",
  "(out.a.ok", "out.a.ok ==", "not out.a.ok", "out.a", "", null, 1];
const SCHEMAS: readonly JsonValue[] = [{}, { type: "object" }, { type: "nope" }, { properties: 1 },
  { required: ["a"], properties: { a: { type: "string" } } },
  { minItems: 1, enum: [1] }, { nope: 1 }, { items: 1 }, []];
const NODE_VALUES: Readonly<Record<string, readonly JsonValue[]>> = {
  id: ID_POOL, type: TYPES, goal: ANY, context: ANY, after: LISTS,
  after_partial: [true, false, "x", null, 1], order_only: LISTS, when: WHENS,
  display_title: ["", "Fix it", "x".repeat(101), null, 1], read_only: [true, false, "yes", null], mode: ["agent", "single_call", "", null, 1],
  on_skip: ["pass", "prune", "", "PASS", null],
  on_fail: ["skip", "abort", "a", "", "ghost", null, 1],
  requires: [{}, { a: ["ok"] }, { ghost: ["ok"] }, { a: ["ok", "nope"] }, 1],
  inputs: [{}, { a: ["ok"] }, { a: ["ok", "nope.path"] }, "x"],
  wake_tier: ["full", "quiet", "silent", "", "FULL", null],
  bead_close: ANY, by: [{}, { opt: { a: "x" } }, 1], where: [{}, { in: "done" }, { param: "p" }, 1],
  output: ANY, publishes: [true, false, "yes"], effects: ANY, keys: [{}, { k: "a.out" },
  { k: "ghost.x" }, { k: "" }, null],
  options: [[], ["a"], ["a", "a"], ["", "a"], null], default_option: ["a", "", "ghost", null, 1],
  question: ANY, hold_timeout: [0, 1, 3600, 999999, "x", null], wait: WAITS,
  suite_proof: ANY, fanout: FANOUTS, tools: [null, [], ["a"], "a"],
  toolsets: [null, [], "none", ["a"], "a"], model: ["", "m", null, 1],
  provider: ["", " p ", "p", null], model_policy: [{}, { require_model: true },
  { require_model: "yes" }, { nope: 1 }],
  fallback_models: [[], ["m"], ["m", "m"], ["m", "m", "m", "m", "m", "m", "m", "m", "m"], "m"],
  reasoning: ["none", "xhigh", "turbo", "", null, 1], schema: SCHEMAS,
  shape: ["quick", "recon", "nope", null, 1], timeout: [0, 60, "x", null, true],
  max_turns: [0, 40, -1, "x", null], run_budget: [{}, { task_total_s: 1 }, { nope: 1 }, 1],
  budget: [{}, { task_total_s: 1 }, 1], max_retry_wall_s: [0, 10, "x", null],
  retry: [{}, { mode: "transient" }, { mode: "nope", transient: 99 }, 1],
  repo: ["", " repo ", "x", null, 1], agent: ANY,
};
const GRAPH_VALUES: Readonly<Record<string, readonly JsonValue[]>> = {
  name: ["", "g", null, 1], description: ["", "d", null], grammar: ["wf/1", "", "wf/2", 1],
  defaults: [{}, { timeout: 60 }, { nope: 1 }, { retry: { mode: "nope" } },
  { context: "{run.K}" }, { reasoning: "turbo" }, { after_partial: true }, { after_partial: "yes" }, null],
  run_context: [{}, { K: { kind: "pin", value: "v" } }, { K: { nope: 1 } }, { K: 1 }, null],
  wake_tier: ["full", "silent", "nope", null], maxConcurrency: [0, 2, 99999, "x", null],
  max_concurrency: [0, 2, "x"], provenance: [{}, { source: "s" }, { nope: 1 }],
  params: [{}, { K: { kind: "pin", value: "v" } }, { K: { nope: 1 } }],
  include: ["lib/done", "", { nodes: [] }, 1],
};

function randNode(r: ReturnType<typeof rng>): JsonObject {
  const node: Record<string, JsonValue> = { id: r.pick(ID_POOL) };
  if (r.chance(0.9)) node["type"] = r.pick(TYPES);
  const keys = Object.keys(NODE_VALUES).sort();
  for (let i = 0, take = 1 + r.int(6); i < take; i += 1) {
    const key = keys[r.int(keys.length)] as string;
    if (key !== "id") node[key] = r.pick(NODE_VALUES[key] as readonly JsonValue[]);
  }
  if (r.chance(0.5) && !("goal" in node)) node["goal"] = "go";
  if (node["id"] === "" || node["id"] === null) delete node["id"];
  return node;
}

function randGraph(r: ReturnType<typeof rng>): JsonObject {
  const graph: Record<string, JsonValue> = {
    nodes: Array.from({ length: 1 + r.int(4) }, () => randNode(r)),
  };
  const keys = Object.keys(GRAPH_VALUES).sort();
  for (let i = 0, take = r.int(5); i < take; i += 1) {
    const key = keys[r.int(keys.length)] as string;
    graph[key] = r.pick(GRAPH_VALUES[key] as readonly JsonValue[]);
  }
  return graph;
}

/** Recursively key-sorted and compact, so one comparison settles both relations. */
function canonical(v: JsonValue): JsonValue {
  if (Array.isArray(v)) return v.map(canonical);
  if (v !== null && typeof v === "object") {
    const out: Record<string, JsonValue> = {};
    for (const key of Object.keys(v).sort()) out[key] = canonical((v as Record<string, JsonValue>)[key] as JsonValue);
    return out;
  }
  return v;
}

const canonicalText = (doc: JsonObject): string => JSON.stringify(canonical(doc));

function agree(a: { ok: boolean; refused: boolean; pairs: string[]; warns: string[] }, b: typeof a): boolean {
  return a.ok === b.ok && a.refused === b.refused && a.pairs.join(",") === b.pairs.join(",") && a.warns.join(",") === b.warns.join(",");
}

function verdict(doc: JsonObject, env: ValidateEnv): { ok: boolean; refused: boolean; pairs: string[]; warns: string[] } {
  let result: ReturnType<typeof validate> | null = null;
  try {
    result = validate(doc, env);
  } catch (error) {
    if (!(error instanceof DoorFault)) throw error;
  }
  const rows = (list: readonly { node: unknown; field: string }[]): string[] => list.map((e) =>
    `${e.node === null || e.node === undefined ? "" : typeof e.node === "string" ? e.node : JSON.stringify(e.node) ?? ""}\u0000${e.field}`).sort();
  if (result === null) return { ok: false, refused: true, pairs: [], warns: [] };
  return result.ok
    ? { ok: true, refused: false, pairs: [], warns: rows(result.warnings.filter((w) => typeof w !== "string") as readonly { node: unknown; field: string }[]) }
    : { ok: false, refused: false, pairs: rows(result.errors), warns: [] };
}

test(`validator relations over generated documents (${DEEP ? "20,000 docs" : "500 docs, PR tier"})`, () => {
  const count = DEEP ? 20_000 : 500;
  const r = rng(SEED);
  const docs = Array.from({ length: count }, () => randGraph(r));
  const env = corpusEnv({ argvStableRoots: ["/srv/wf-stable"] });
  const splitsAt = (doc: JsonObject): boolean =>
    !agree(verdict(JSON.parse(JSON.stringify(doc)) as JsonObject, env), verdict(JSON.parse(canonicalText(doc)) as JsonObject, env));

  const splits = docs.filter(splitsAt);
  if (splits.length > 0) {
    const shrunk = splits.slice(0, 5).map((doc) => `  minimal document: ${canonicalText(shrinkDoc(doc, splitsAt).doc)}`);
    assert.fail(`${String(splits.length)} of ${String(count)} documents split a relation (seed ${String(SEED)}):\n${shrunk.join("\n")}`);
  }
  console.log(`prop-validate: ${String(count)} documents, relations agree (seed ${String(SEED)})`);
});
