// A graph with its values filled in by hand and the same graph with `{run.*}` and those values are accepted,
// refused and launched alike when the references sit in `profile` and `bead_close`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { corpusEnv } from "./recorded/corpus-env.ts";
import { open, validate, want } from "../src/index.ts";
import { gauntletCase, rng, type Rng } from "./support/gen.ts";
import { NO_FILES } from "./support/simulate.ts";

const CASES = 32;
const SEED = 20261231;
const PROFILES = ["reader", "critic", "reviewer"] as const;
const REF = /\{run\.([^{}]*)\}/gu;

type JsonObject = { [key: string]: unknown };

const isObj = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

/** The oracle: replace every reference with its value, leaving the rest as written. */
function fill(text: string, values: Readonly<Record<string, string>>): string {
  return text.replace(REF, (whole, key: string) => Object.hasOwn(values, key) ? values[key] as string : whole);
}

type Placed = { readonly key: string; readonly field: string };

function twinOf(graph: JsonObject, values: Readonly<Record<string, string>>): JsonObject {
  const out = structuredClone(graph);
  for (const node of out["nodes"] as JsonObject[]) {
    if (typeof node["profile"] === "string") node["profile"] = fill(node["profile"] as string, values);
    const close = node["bead_close"];
    if (isObj(close)) {
      for (const field of ["store", "id", "actor"]) {
        if (typeof close[field] === "string") close[field] = fill(close[field] as string, values);
      }
    }
  }
  return out;
}

function makeCase(seed: number, at: number): { readonly graph: JsonObject; readonly values: Readonly<Record<string, string>>; readonly placed: readonly Placed[] } {
  const graph = structuredClone(gauntletCase(seed, 5 + (seed % 4)).graph) as JsonObject;
  const r: Rng = rng((seed ^ 0x5f37_59df) >>> 0);
  const values: Record<string, string> = {};
  const placed: Placed[] = [];
  let next = 0;
  const take = (): string => {
    const key = `K${String(at)}_${String(next)}`;
    next += 1;
    return key;
  };
  let agents = 0;
  for (const node of graph["nodes"] as JsonObject[]) {
    if (node["type"] !== "agent") continue;
    agents += 1;
    if (agents === 1 || r.chance(0.5)) {
      const key = take();
      values[key] = at % 7 === 0 && agents === 1 ? "ghost" : r.pick([...PROFILES]);
      node["profile"] = `{run.${key}}`;
      placed.push({ key, field: "profile" });
    }
    if (r.chance(0.5)) {
      const key = take();
      const field = r.pick(["store", "id", "actor"] as const);
      values[key] = r.chance(0.15) ? "a b" : `w${String(at)}x${String(next)}`;
      const close = isObj(node["bead_close"]) ? node["bead_close"] : { store: `s${String(at)}`, id: `b${String(at)}` };
      close[field] = `{run.${key}}`;
      node["bead_close"] = close;
      placed.push({ key, field: `bead_close.${field}` });
    }
  }
  assert.ok(placed.some(({ field }) => field === "profile"), "the case placed no profile reference");
  values["unusedPad"] = "pad";
  return { graph, values, placed };
}

const env = { ...corpusEnv({ pathDirs: ["/usr/bin", "/bin"] }), serves: { profile: [...PROFILES], bead_close: true as const } };
const host = { nowMs: 0, draw: () => 0, files: NO_FILES };
const model = { provider: "test", modelId: "test" };
const opening = (args: Record<string, unknown>) => ({ env, model, runDir: "/tmp/weef-prop-profile", args });

function launched(graph: unknown, args: Record<string, unknown>): string {
  const done = open(graph, opening(args), host);
  if ("refused" in done) return `refused ${done.refused.errorType}: ${done.refused.error}`;
  return JSON.stringify({ graph: done.run.launch.graph, prompts: want(done.run).prompts.length });
}

test("a profile holding a run reference is filled before it is judged, and a literal one is still judged", () => {
  let accepted = 0;
  for (let at = 0; at < CASES; at += 1) {
    const seed = (SEED + at * 7919) >>> 0;
    const made = makeCase(seed, at);
    const where = `case ${String(at)}`;

    const fromFile = launched(made.graph, { runContext: made.values });
    const twin = launched(twinOf(made.graph, made.values), {});
    assert.equal(fromFile, twin, `${where}: a graph with references differs from its hand-filled twin`);
    if (!fromFile.startsWith("refused")) accepted += 1;
    assert.equal(validate(made.graph, env).ok, true, `${where}: a profile with a reference was judged before it was filled`);
    const unfilled = open(made.graph, opening({}), host);
    assert.ok("refused" in unfilled, `${where}: a launch without values left a reference unfilled`);

    const short: Record<string, string> = { ...made.values };
    const lost = made.placed.find(({ key }) => key !== "unusedPad");
    assert.ok(lost !== undefined);
    delete short[lost.key];
    const refused = open(made.graph, opening({ runContext: short }), host);
    assert.ok("refused" in refused, `${where}: a launch with no value for ${lost.key} was taken`);
    assert.ok(refused.refused.error.includes(lost.key), `${where}: the refusal does not name ${lost.key}: ${refused.refused.error}`);
  }
  assert.ok(accepted * 2 > CASES, `only ${String(accepted)} of ${String(CASES)} generated graphs were accepted, so the equality is mostly about refusals`);

  const ghost = open({ name: "ghost", nodes: [{ id: "a", type: "agent", goal: "hi", profile: "ghost" }] }, opening({}), host);
  assert.ok("refused" in ghost && /profile 'ghost' cannot be used/u.test(ghost.refused.error));
});

test("a profile reference with no value is refused, a ghost in a dropped step is not judged, and a key only bead_close reads counts as used", () => {
  const bare = { name: "bare", nodes: [{ id: "a", type: "agent", goal: "hi", profile: "{run.who}" }] };
  const unfilled = open(bare, opening({}), host);
  assert.ok("refused" in unfilled && /profile '\{run\.who\}' cannot be used/u.test(unfilled.refused.error),
    "refused" in unfilled ? unfilled.refused.error : "a launch with an unfilled profile reference was taken");
  const profileless = { ...env, serves: { ...env.serves, profile: [] } };
  const judged = validate(bare, profileless);
  assert.equal(judged.ok, false, "a host with no profiles took a profile reference without values");

  const dropped = {
    name: "dropped",
    params: { size: { kind: "tune", domain: ["s", "l"], default: "s" } },
    nodes: [
      { id: "e", type: "echo", output: "ok" },
      { id: "a", type: "agent", goal: "work", profile: "ghost", where: { param: "size", in: ["l"] } },
    ],
  };
  const ran = open(dropped, opening({ runContext: { size: "s" } }), host);
  assert.ok("run" in ran, "refused" in ran ? ran.refused.error : "a ghost in a step where drops was refused");
  const replaced = {
    name: "replaced",
    params: { size: { kind: "tune", domain: ["s", "l"], default: "s" } },
    nodes: [{ id: "a", type: "agent", goal: "work", profile: "ghost", by: { size: { s: { profile: "reader" } } } }],
  };
  const picked = open(replaced, opening({ runContext: { size: "s" } }), host);
  assert.ok("run" in picked, "refused" in picked ? picked.refused.error : "a by-case replacing a ghost profile was refused");

  const required = {
    name: "required",
    run_context: { required: ["ticket"] },
    nodes: [{ id: "a", type: "agent", goal: "work", bead_close: { store: "s", id: "{run.ticket}" } }],
  };
  const checked = validate(required, env);
  assert.equal(checked.ok, true, checked.ok ? "" : checked.errors[0]?.msg ?? "a key only bead_close reads counted as unused");
  const inCase = {
    name: "case",
    params: { size: { kind: "tune", domain: ["s", "l"], default: "s" }, ticket: { kind: "pin" } },
    nodes: [{ id: "a", type: "agent", goal: "work", by: { size: { l: { bead_close: { store: "s", id: "{run.ticket}" } } } } }],
  };
  const cased = validate(inCase, env);
  assert.equal(cased.ok, true, cased.ok ? "" : cased.errors[0]?.msg ?? "a key only a `by` case of bead_close reads counted as unused");
});

test("a filled bead_close is judged, and each bad value is refused as its hand-written twin", () => {
  const closed = (close: Record<string, string>) => ({ name: "close", nodes: [{ id: "a", type: "agent", goal: "work", bead_close: close }] });
  for (const [close, value] of [
    [{ store: "s", id: "{run.t}" }, "a b"],
    [{ store: "{run.t}", id: "b" }, "a\nb"],
    [{ store: "s", id: "{run.t}" }, "x{f}"],
  ] as const) {
    const filled = launched(closed(close), { runContext: { t: value } });
    assert.ok(filled.startsWith("refused"), `a filled bead_close with ${JSON.stringify(value)} was taken`);
    assert.equal(filled, launched(twinOf(closed(close), { t: value }), {}), `bead_close ${JSON.stringify(value)} differs from its twin`);
  }
});

test("a bead_close reference with no value is refused at launch, in store, id and actor", () => {
  for (const field of ["store", "id", "actor"] as const) {
    const close = field === "store" ? { store: "{run.t}", id: "b" } : field === "id" ? { store: "s", id: "{run.t}" } : { store: "s", id: "b", actor: "{run.t}" };
    const graph = { name: "close", nodes: [{ id: "a", type: "agent", goal: "work", bead_close: close }] };
    const unfilled = open(graph, opening({}), host);
    assert.ok("refused" in unfilled && unfilled.refused.error.includes(`bead_close.${field} references {run.t}`),
      "refused" in unfilled ? unfilled.refused.error : `a launch without values took bead_close.${field} unfilled`);
    const filled = open(graph, opening({ runContext: { t: "w-1" } }), host);
    assert.ok("run" in filled, "refused" in filled ? filled.refused.error : "");
  }
  const unserved = { ...env, serves: { profile: [...PROFILES] } };
  const refused = open({ name: "close", nodes: [{ id: "a", type: "agent", goal: "work", bead_close: { store: "s", id: "{run.t}" } }] }, { ...opening({}), env: unserved }, host);
  assert.ok("refused" in refused && refused.refused.errorType === "host_bound_key",
    "refused" in refused ? `${refused.refused.errorType}: ${refused.refused.error}` : "a host that does not serve bead_close took the step");
});

test("a bead_close reference in a step where takes away asks for no value and no syntax scan, and a kept one does", () => {
  const graph = (inWhere: readonly string[], id: string, declared = true) => ({
    name: "close",
    params: { size: { kind: "tune", domain: ["s", "l"], default: "s" }, ...(declared ? { ticket: { kind: "pin" } } : {}) },
    nodes: [
      { id: "e", type: "echo", output: "ok" },
      { id: "a", type: "agent", goal: "work", bead_close: { store: "s", id }, where: { param: "size", in: inWhere } },
    ],
  });
  const dropped = open(graph(["l"], "{run.ticket}"), opening({ runContext: { size: "s" } }), host);
  assert.ok("run" in dropped, "refused" in dropped ? dropped.refused.error : "");
  const kept = open(graph(["s"], "{run.ticket}"), opening({ runContext: { size: "s", ticket: "w-1" } }), host);
  assert.ok("run" in kept, "refused" in kept ? kept.refused.error : "");
  const close = ((kept.run.launch.graph["nodes"] as JsonObject[]).find(({ id }) => id === "a") ?? {})["bead_close"];
  assert.deepEqual(close, { store: "s", id: "w-1" });
  const noValue = open(graph(["s"], "{run.ticket}"), opening({ runContext: { size: "s" } }), host);
  assert.ok("refused" in noValue && noValue.refused.error.includes("ticket"), "a kept bead_close asked for no value");
  const badDropped = open(graph(["l"], "{run.issue-no}", false), opening({ runContext: { size: "s" } }), host);
  assert.ok("run" in badDropped, "refused" in badDropped ? badDropped.refused.error : "");
  const badKept = open(graph(["s"], "{run.issue-no}", false), opening({ runContext: { size: "s" } }), host);
  assert.ok("refused" in badKept && /malformed/u.test(badKept.refused.error), "a kept malformed bead_close was taken");
});
