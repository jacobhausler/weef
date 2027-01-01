// A consolidate step's status says whether an answer that existed was lost, and names every item no batch took in.
// Random fan-outs and batches: items answer, die or are cancelled by a quorum bar; batches answer or die.
// The oracle reads the fan-out's closed rows and the batches that were actually started and ended.
import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject, JsonValue } from "../src/grammar/types.ts";
import { rng } from "./support/gen.ts";
import { simulate, typedGraph, type MemoryStore, type TapeEntry } from "./support/simulate.ts";

type Row = Readonly<Record<string, JsonValue>>;
const SEED = Number(process.env["GAUNTLET_SEED"] ?? "20261231") >>> 0;
const CASES = Number(process.env["GAUNTLET_CASES"] ?? "400");
const START_MS = 1_700_000_000_000;
const SERVED = new Set(["done", "partial"]);

function play(seed: number) {
  const r = rng(seed);
  const count = 2 + r.int(4);
  const mode = r.pick(["none", "all", "some", "random"] as const);
  const batch = mode === "some" ? 1 : 1 + r.int(Math.min(3, count));
  const policy = r.int(3);
  const answeredCount = mode === "some" ? 2 + r.int(count - 1) : r.int(count + 1);
  const answered = new Set<number>();
  while (answered.size < answeredCount) answered.add(r.int(count));
  const quorum = 1 + r.int(count - 1);
  const fanout: JsonObject = {
    goal: "do {item}",
    items: Array.from({ length: count }, (_v, at) => `i${String(at)}`),
    ...(policy === 0 ? { quorum_mode: "all" } : policy === 2 ? { quorum } : {}),
  };
  const agents: Record<string, TapeEntry> = {};
  for (let at = 0; at < count; at += 1) {
    agents[`fan#${String(at)}`] = answered.has(at)
      ? { answer: { at }, sleep_before: r.int(3) }
      : { exit: 1, sleep_before: r.int(2) };
  }
  for (let number = 1; number <= count; number += 1) {
    const dies = mode === "all" ? true
      : mode === "some" ? number % 2 === 0
        : mode === "random" ? r.chance(0.5) : false;
    agents[`fold#${String(number)}`] = dies ? { exit: 1, sleep_before: r.int(2) } : { answer: { n: number }, sleep_before: r.int(2) };
  }
  const { graph, wire } = typedGraph({
    name: "consolidate-status",
    nodes: [
      { id: "fan", type: "agent", goal: "do {item}", fanout },
      { id: "fold", type: "agent", goal: "fold", after: ["fan"], consolidate: { from: "fan", batch } },
    ],
  });
  const store: MemoryStore = { children: [] };
  const itemConcurrency = mode === "some" ? count : 1 + r.int(count);
  const sim = simulate({
    name: "consolidate-status", graph, wire, trace: {},
    script: { node_timeout: 60, concurrency: count + 2, item_concurrency: itemConcurrency, agents },
  }, START_MS, store);
  const rows = sim.trace["nodes"] as Record<string, Row>;
  return { sim, store, fan: rows["fan"] ?? {}, fold: rows["fold"] ?? {} };
}

/** One batch child: its number, the item indices its prompt carried, and whether it ended served. */
function observedBatches(store: MemoryStore): { readonly batch: number; readonly items: readonly number[]; readonly served: boolean }[] {
  const out: { readonly batch: number; readonly items: readonly number[]; readonly served: boolean }[] = [];
  for (const child of store.children) {
    const [node, number] = child.key.split("#");
    if (node !== "fold") continue;
    const text = child.speech.before.at(-1)?.parts.map((part) => (part.kind === "text" ? part.text : "")).join("") ?? "";
    const body = /```json\n([\s\S]*?)\n```/u.exec(text)?.[1];
    assert.ok(body !== undefined, `a batch prompt carries its rows: ${text.slice(0, 200)}`);
    const parsed = JSON.parse(body) as { readonly index: number }[];
    out.push({
      batch: Number(number),
      items: parsed.map(({ index }) => index),
      served: child.end !== undefined && child.end.death === undefined && child.killed !== true,
    });
  }
  return out.sort((a, b) => a.batch - b.batch);
}

test("a consolidate step's status says whether an answer that existed was lost, and missing names every item no batch took in", () => {
  const seen = { full: 0, shortDone: 0, failedNothing: 0, partial: 0, sourceFailed: 0 };
  for (let nth = 0; nth < CASES; nth += 1) {
    const seed = (SEED + nth * 7919) >>> 0;
    const { sim, store, fan, fold } = play(seed);
    const where = `GAUNTLET_SEED=${String(seed)} GAUNTLET_CASES=1`;
    const fanRows = ((fan["output"] ?? {}) as Row)["all_results"] as readonly Row[] | undefined ?? [];
    const answered = fanRows.flatMap((row, at) => SERVED.has(String(row["status"])) ? [at] : []);
    if (String(fan["status"]) === "failed") {
      seen.sourceFailed += 1;
      assert.equal(String(fold["status"]), "failed", `${where}: a failed source keeps the consolidate step failed`);
      assert.equal(fold["error_class"], "precondition", where);
      assert.match(String(fold["error"]), /^consolidate source failed: fan-out fan failed/u, where);
      continue;
    }
    const batches = observedBatches(store);
    const covered = new Set(batches.filter((batch) => batch.served).flatMap((batch) => batch.items));
    const all = Array.from({ length: fanRows.length }, (_v, at) => at);
    const missing = all.filter((at) => !covered.has(at));
    const lost = answered.filter((at) => !covered.has(at));
    const taken = answered.filter((at) => covered.has(at));
    const output = (fold["output"] ?? {}) as Row;
    assert.deepEqual(output["missing"], missing, `${where}: missing names every item no batch took in`);
    assert.equal(output["consolidated"], covered.size, `${where}: consolidated is what served batches took in`);
    assert.equal(output["verdict"], missing.length === 0 ? "consolidated" : "consolidated_partial", where);
    const shown = (output["batches"] as readonly Row[] | undefined ?? []).map((row) => ({
      batch: Number(row["batch"]), items: row["items"] as readonly number[], served: SERVED.has(String(row["status"])),
    }));
    assert.deepEqual(shown, batches, `${where}: output batches match the batch children`);
    const expected = lost.length === 0 ? "done" : taken.length === 0 ? "failed" : "partial";
    assert.equal(String(fold["status"]), expected, `${where}: answered ${answered.join()}, taken ${taken.join()}, lost ${lost.join()}`);
    if (expected === "done") {
      if (missing.length > 0) seen.shortDone += 1; else seen.full += 1;
      assert.equal(fold["error_class"], undefined, where);
    } else if (expected === "partial") {
      seen.partial += 1;
      const record = sim.records.get("fold" as never) as unknown as { readonly remaining?: JsonValue[] } | undefined;
      assert.deepEqual(record?.remaining, missing, `${where}: remaining names what is still owed`);
    } else {
      seen.failedNothing += 1;
      assert.equal(fold["error_class"], "precondition", where);
      assert.match(String(fold["error"]), /^no item was taken in: /u, where);
    }
  }
  if (CASES >= 400) {
    for (const [kind, count] of Object.entries(seen)) assert.ok(count >= 5, `${kind}: only ${String(count)} of ${String(CASES)}: ${JSON.stringify(seen)}`);
  }
});
