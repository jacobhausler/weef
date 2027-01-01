// A consolidate step over a random order of commands, behind a fan-out that may lose items, files, its repository and its
// budget, and before steps that take what there is. What the run spent is what it was asked for, no answer is folded twice
// unless a whole retry or an edit asks for it, no command changes the record of a step that it does not name, no answer stands
// for another item than its own, a step that starts over begins once no step before it is still to come, the view says what it
// waits for, a failure that is caught never costs it the answers that it waited to fold, and a run whose provider is back ends
// without an edit, but for one whose fan-out failed and was caught: the step that should fold it then says so.
import assert from "node:assert/strict";
import test from "node:test";
import { answerFence } from "../src/engine/answer.ts";
import type { JsonObject, JsonValue } from "../src/grammar/types.ts";
import {
  amendment, hostEnv, open, spoke, tell, view, want,
  type Command, type Host, type Receipt, type Round, type Run,
} from "../src/index.ts";
import { rng } from "./support/gen.ts";
import { agent, NO_FILES } from "./support/simulate.ts";

const SEED = Number(process.env["GAUNTLET_SEED"] ?? "20261231") >>> 0;
const CASES = Number(process.env["GAUNTLET_CASES"] ?? (process.env["GAUNTLET_DEEP"] === "1" ? "2000" : "200"));
const OPENING = { env: { ...hostEnv(), serves: { repo: true as const } }, model: { provider: "test", modelId: "test" } };
const PARTS = "out/parts.md";

type Row = { readonly item: JsonValue; readonly status: string; readonly error_class?: string; readonly output?: { readonly of?: JsonValue } };
type Kept = { readonly status: string; readonly error?: string; readonly output?: { readonly all_results?: readonly Row[]; readonly missing?: readonly number[]; readonly consolidated?: number; readonly read?: number } };

class Provider {
  run: Run;
  nowMs = 1_000_000;
  /** Whether the file of the fan-out is there, and whether its repository has work that nobody has committed. */
  there = false;
  dirty = false;
  readonly rounds: Record<string, Round> = {};
  /** What every prompt that was answered or died was metered, once each. A prompt still at work is counted when it ends. */
  paid = 0;
  readonly #where: string;
  #commands = 0;

  constructor(graph: JsonObject, where: string) {
    this.#where = where;
    const door = open(graph, { ...OPENING, runDir: "/tmp/weef-consolidate-retry" }, this.host);
    assert.ok("run" in door, "refused" in door ? JSON.stringify(door.refused) : "");
    this.run = door.run;
    this.#settle();
  }

  get host(): Host {
    return {
      nowMs: this.nowMs, draw: () => 0, files: { ...NO_FILES, read: (path) => path === PARTS && this.there ? Buffer.from("parts") : undefined },
      unkept: () => this.dirty ? "it has uncommitted changes" : undefined,
    };
  }
  get prompts() { return want(this.run).prompts; }
  get records(): Readonly<Record<string, Kept | undefined>> { return this.run.wave.records as unknown as Record<string, Kept>; }

  /** Ends the prompt under that key: with an answer, or with a death. Metered whatever it did. */
  end(key: string, how: JsonValue | "dies", tokens: number): void {
    const prompt = this.prompts.find((one) => one.key === key);
    assert.ok(prompt !== undefined && this.rounds[prompt.id]?.state === "running", `${this.#where}: ${key} is not at work`);
    this.paid += tokens;
    const turns = spoke(how === "dies" ? "no" : answerFence(how)).map((turn) => ({ ...turn, inputTokens: tokens }));
    this.rounds[prompt.id] = { state: "ended", turns, endedAtMs: this.nowMs, ...(how === "dies" ? { death: { kind: "exit", code: 1, capture: "it broke" } } : {}) };
    this.#settle();
  }

  tell(command: Command extends infer C ? C extends Command ? Omit<C, "id"> : never : never): Receipt {
    this.#commands += 1;
    const whole = { ...command, id: `c${String(this.#commands)}` } as Command;
    this.#settle(whole);
    return this.run.receipts?.[whole.id] as Receipt;
  }

  /** Edits the goal of one step, or changes nothing. */
  amend(edited?: string): Receipt {
    const graph = structuredClone(this.run.launch.graph) as unknown as { nodes: Record<string, JsonValue>[] };
    for (const node of graph.nodes) if (node["id"] === edited) node["goal"] = `${String(node["goal"])}, edited`;
    const door = amendment(this.run, graph, { env: OPENING.env });
    assert.ok("launch" in door, "refused" in door ? JSON.stringify(door.refused) : "");
    return this.tell({ do: "amend", launch: door.launch, accept: door.discarded });
  }

  #settle(command?: Command): void {
    let told = command === undefined ? [] : [command];
    for (let wakes = 0; ; wakes += 1) {
      assert.ok(wakes < 100, `${this.#where}: the run never settles`);
      for (const { id } of this.prompts) this.rounds[id] ??= { state: "running", turns: [] };
      const was = this.run;
      this.nowMs += 1;
      this.run = JSON.parse(JSON.stringify(tell(was, told, { rounds: this.rounds }, this.host))) as Run;
      const receipt = told[0] === undefined ? undefined : this.run.receipts?.[told[0].id];
      const again = receipt !== undefined && "again" in receipt ? receipt.again.map(String) : [];
      for (const [id, record] of Object.entries(was.wave.records)) {
        // `on_fail` catches a failure once nothing else can move.
        const caught = record?.status === "failed" && this.records[id]?.status === "skipped";
        if (!caught && !again.includes(id)) assert.equal(JSON.stringify(this.records[id]), JSON.stringify(record), `${this.#where}: the record of ${id} changed with ${JSON.stringify(told.map((one) => one.do))}, and the receipt says ${JSON.stringify(receipt)}`);
      }
      told = [];
      if (JSON.stringify(this.run) === JSON.stringify(was)) return;
    }
  }
}

type Fold = { readonly index: number; readonly gen: number };

/** The rows of the prompt a batch was given: which item, and which of its answers. */
function rowsOf(text: string): readonly Fold[] {
  const from = text.indexOf("```json\n", text.indexOf("## Batch ")) + "```json\n".length;
  const rows = JSON.parse(text.slice(from, text.indexOf("\n```", from))) as { readonly index: number; readonly output: { readonly gen: number } }[];
  return rows.map(({ index, output: { gen } }) => ({ index, gen }));
}

test("a consolidate step over random commands spends what it was asked for, leaves alone what it does not name, and ends without an edit", () => {
  const seen = {
    retried: 0, whole: 0, stopped: 0, amended: 0, edited: 0, killed: 0, foldedAgain: 0, batches: 0,
    failedItem: 0, cancelledItem: 0, fileTaken: 0, repoTaken: 0, budgetUsedUp: 0, leftPartial: 0, askedPartial: 0, readEarlier: 0, listAnew: 0, listKept: 0, waitsForInput: 0, inputCaught: 0, fanCaught: 0, behindCaught: 0, besideFailed: 0,
  };
  for (let nth = 0; nth < CASES; nth += 1) {
    const seed = (SEED + nth * 7919) >>> 0;
    runCase(seed, `GAUNTLET_SEED=${String(seed)} GAUNTLET_CASES=1`);
  }
  if (CASES >= 200) for (const [kind, times] of Object.entries(seen)) assert.ok(times > 0, `no case ever had: ${kind}`);
  if (process.env["SHOW_MET"] !== undefined) console.log(JSON.stringify(seen));

  function runCase(seed: number, where: string): void {
    const r = rng(seed);
    const items = Array.from({ length: 3 + r.int(4) }, (_v, at) => `i${String(at)}`);
    const promise: JsonObject = r.pick([{}, { effects: [{ file: PARTS }] }, { repo: "/srv/repo" }]);
    const quorum: JsonObject = r.pick([{}, { quorum_mode: "all" }, { quorum: 1 + r.int(items.length - 1) }]);
    const capped = r.chance(0.15);
    const lateInput = r.chance(0.15);
    const beside = lateInput || r.chance(0.3);
    const caught: JsonObject = r.chance(0.3) ? { on_fail: "skip" } : {};
    const ctxCaught: JsonObject = beside && r.chance(0.5) ? { on_fail: r.pick(["skip", "side"]) } : {};
    // `late` is behind a failure that is caught, and that one behind the failure of `src`, which is not.
    const between = r.chance(0.4);
    const waited = [...(beside ? ["ctx"] : []), ...(between ? ["late"] : [])];
    const graph: JsonObject = {
      name: "fold", ...(capped ? { budget: { tokens: 20 + r.int(60) } } : {}), nodes: [
        { id: "fan", type: "agent", goal: "do {item}", retry: { bounded: 0, transient: 0 }, fanout: { goal: "do {item}", items, ...quorum }, ...promise, ...caught },
        agent("ctx", ctxCaught),
        ...(between ? [
          agent("src", { fanout: { goal: "do {item}", items: ["one"] } }),
          agent("mid", { after: ["src"], consolidate: { from: "src", batch: 1 }, on_fail: r.pick(["skip", "side"]) }),
          agent("x"), agent("late", { after: ["mid", "x"] }),
        ] : []),
        agent("fold", { after: ["fan", ...waited], ...(lateInput ? { inputs: ["ctx.rules"] } : {}), consolidate: { from: "fan", batch: r.pick([1, 1, 2, 3]) } }),
        // It takes away what the fan-out left.
        agent("move", { after: ["fan"] }),
        agent("report", { after: ["fold"], after_partial: true }),
        agent("redo", { after: ["fold"], after_partial: true, when: "out.fold.verdict == 'consolidated_partial'", skip_ok: true, fanout: { goal: "redo {item}", items_from: "fold.missing", quorum_mode: "all" } }),
        ...(r.chance(0.5) ? [agent("next", { after: ["fold"] })] : []),
        agent("side"),
      ], result: "side",
    };
    const world = new Provider(graph, where);
    const gens = new Map<number, number>();
    /** Every (item, answer) a batch was asked to fold, and how many batches folded it. */
    const folded = new Map<string, number>();
    let allowed = 1;
    /** The steps that a retry has said are made of an earlier result, since they last ended. */
    const outdated = new Set<string>();

    const answers = (key: string, text: string): void => {
      const [step = "", nth = "0"] = (key.split("@")[0] ?? "").split("#");
      if (step === "fan") {
        const gen = (gens.get(Number(nth)) ?? 0) + 1;
        gens.set(Number(nth), gen);
        world.there = true;
        world.end(key, { gen }, 5);
      } else if (step === "fold") {
        for (const { index, gen } of rowsOf(text)) {
          const answer = `${String(index)}@${String(gen)}`;
          const times = (folded.get(answer) ?? 0) + 1;
          folded.set(answer, times);
          if (times > 1) seen.foldedAgain += 1;
          assert.ok(times <= allowed, `${where}: answer ${String(gen)} of item ${String(index)} was folded by batch ${String(times)}, and only ${String(allowed)} may`);
        }
        if (lateInput) assert.match(text, "on_fail" in ctxCaught ? /count twice|ctx\.rules \(skipped/u : /count twice/u, `${where}: a batch was asked without its inputs`);
        seen.batches += 1;
        world.end(key, { consolidated: 1 }, 7);
      } else if (step === "move") {
        if (world.prompts.some((one) => one.key.startsWith("fold#"))) {
          if ("effects" in promise) seen.fileTaken += 1;
          if ("repo" in promise) seen.repoTaken += 1;
        }
        world.there = false;
        world.dirty = true;
        world.end(key, { ok: 1 }, 3);
      } else {
        outdated.delete(step);
        world.end(key, step === "report" ? { read: Number(/"consolidated": (\d+)/u.exec(text)?.[1]) }
          : step === "redo" ? { of: Number(/redo (\d+)/u.exec(text)?.[1]) } : { rules: "count twice" }, 3);
      }
    };
    const retry = (whole: boolean): boolean => {
      const { fold, next, redo } = world.records;
      const receipt = world.tell({ do: "retry", whole });
      if (!("again" in receipt)) return false;
      const again = receipt.again.map(String);
      if (fold?.status === "partial") {
        const blocks = next?.status === "failed";
        assert.equal(again.includes("fold"), blocks, `${where}: a partial consolidate step that blocks ${blocks ? "a step" : "nothing"} was${blocks ? " not" : ""} asked again`);
        seen[blocks ? "askedPartial" : "leftPartial"] += 1;
        if (redo?.status === "failed" && redo.output?.all_results?.some(({ status }) => status === "done") === true) seen[blocks ? "listAnew" : "listKept"] += 1;
      }
      for (const { step } of receipt.invalidated ?? []) outdated.add(String(step));
      if (whole) { seen.whole += 1; allowed += 1; } else seen.retried += 1;
      return true;
    };
    const check = (): void => {
      assert.equal(view(world.run).spend ?? 0, world.paid, `${where}: the run says it spent ${String(view(world.run).spend)} where it was asked ${String(world.paid)}`);
      const { fan, fold, report, redo } = world.records;
      assert.notEqual(world.run.ended?.closer?.kind, "graph-stuck", `${where}: the run ended, and no step says why`);
      const rows = fan?.output?.all_results ?? [];
      if (rows.some(({ status, error_class: why }) => status === "failed" && why !== "cancelled")) seen.failedItem += 1;
      if (rows.some(({ error_class: why }) => why === "cancelled")) seen.cancelledItem += 1;
      const list = (redo?.output?.all_results ?? []).filter(({ status }) => status === "done");
      for (const { item, output } of list) assert.equal(output?.of, item, `${where}: an answer to item ${String(output?.of)} stands under item ${String(item)}`);
      if (fold?.output?.missing === undefined) return;
      if (report?.status === "done" && report.output?.read !== fold.output.consolidated) {
        assert.ok(outdated.has("report"), `${where}: the report has read ${String(report.output?.read)} of ${String(fold.output.consolidated)}, and nothing says so`);
        seen.readEarlier += 1;
      }
      if (redo?.status === "done" && JSON.stringify(redo.output?.all_results?.map(({ item }) => item)) !== JSON.stringify(fold.output.missing)) {
        assert.ok(outdated.has("redo"), `${where}: the list that was done again is not what is missing, and nothing says so`);
      }
    };

    let startsOver = false;
    /** The batch with which the step began again, and the failed steps that the view had it wait for until then. */
    let began: string | undefined;
    let named: readonly string[] = [];
    for (let acts = 0; acts < 32; acts += 1) {
      const over = JSON.stringify(world.records["fan"]);
      const first = (): string | undefined => world.prompts.find(({ key }) => /^fold#1(?:@|$)/u.test(key))?.key;
      const at = first();
      const what = world.prompts.length === 0 ? r.pick([10, 10, 10, 11]) : r.int(12);
      const prompt = world.prompts.length === 0 ? undefined : r.pick([...world.prompts]);
      if (prompt !== undefined && what < 8) {
        // Batches, the list that is made of what they lost, and the step they read fail often enough for a retry to find some of them done.
        if (r.chance(/^(?:fold|redo|ctx|src)#/u.test(prompt.key) ? 0.5 : 0.25)) world.end(prompt.key, "dies", 4);
        else answers(prompt.key, prompt.text);
      } else if (what === 8) {
        if (!("refused" in world.tell({ do: "kill", step: r.pick(["fold", "fan", "side", "redo"]) }))) seen.killed += 1;
      } else if (what === 9) {
        if (r.chance(0.4) && !("refused" in world.tell({ do: "stop" }))) seen.stopped += 1;
      } else if (what === 10) {
        if (retry(r.chance(0.3))) began = undefined;
      } else {
        const edited = r.pick([undefined, "side", "fold", "ctx", ...(between ? ["mid", "mid"] : [])]);
        if ("refused" in world.amend(edited)) continue;
        seen[edited === undefined ? "amended" : "edited"] += 1;
        if (edited === "fold" || edited === "mid" || (edited === "ctx" && beside)) [allowed, began] = [allowed + 1, undefined];
      }
      // With a fan-out that runs again it begins as it did at first, and waits for nothing else.
      if (over !== undefined && over === JSON.stringify(world.records["fan"]) && first() !== undefined && first() !== at) {
        began = first();
        for (const id of named) assert.notEqual(world.records[id]?.status, "failed", `${where}: the view had the consolidate step wait for ${id}, which had failed for good`);
        if (between && world.records["mid"]?.status === "skipped") seen.behindCaught += 1;
        if (waited.some((id) => world.records[id]?.status === "failed")) seen.besideFailed += 1;
      }
      const late = began === undefined ? undefined : world.prompts.find(({ key }) => waited.includes(key.split("#")[0] ?? ""))?.key;
      assert.equal(late, undefined, `${where}: ${String(began)} began before ${String(late)}, which the consolidate step waits for`);
      if (world.run.ended !== undefined) check();
      if (startsOver && "on_fail" in ctxCaught) {
        assert.doesNotMatch(world.records["fold"]?.error ?? "", /inputs: .* not resolvable/u, `${where}: the consolidate step waited for its inputs, and failed over a step whose failure is caught`);
        if (world.records["ctx"]?.status === "skipped") seen.inputCaught += 1;
      }
      const fold = view(world.run).steps.find(({ id }) => id === "fold");
      startsOver = fold?.state === "pending" && world.records["fan"] !== undefined;
      named = startsOver && fold?.state === "pending" ? fold.waitsFor.filter((id) => world.records[id]?.status === "failed") : [];
      // A run that its budget is ending starts nothing more, whatever a step waits for.
      if (world.run.ended !== undefined || capped || fold?.state !== "pending") continue;
      assert.notDeepEqual(fold.waitsFor, [], `${where}: the consolidate step has not begun, and the view says that it waits for nothing`);
      if (startsOver) seen.waitsForInput += 1;
    }

    // The provider is back: an owner who only answers, retries and amends without a change brings the run to its end.
    for (let tries = 0; tries < 16 && world.run.ended?.verdict !== "done" && world.run.ended?.verdict !== "partial"; tries += 1) {
      for (let next = world.prompts[0]; next !== undefined; next = world.prompts[0]) answers(next.key, next.text);
      if (world.run.ended?.verdict === "stopped") world.amend();
      else if (world.run.ended?.verdict === "failed") assert.ok(retry(false), `${where}: a run with its provider back failed, and nothing more could be done`);
    }
    if (world.run.ended?.verdict === "partial") seen.budgetUsedUp += 1;
    const { fan, fold } = world.records;
    if (fan?.status === "skipped" && /fan-out fan (?:failed|was skipped)$/u.test(fold?.error ?? "")) seen.fanCaught += 1;
    else assert.ok(world.run.ended?.verdict === "done" || (capped && world.run.ended?.verdict === "partial"), `${where}: the run ended ${String(world.run.ended?.verdict)}`);
    check();
  }
});
