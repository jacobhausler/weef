// A consolidate step over a random order of commands: what it spent is what it was asked for, no answer is folded
// twice unless a whole retry or an edit asks for it, and a run whose provider is back ends without an edit.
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
const CASES = Number(process.env["GAUNTLET_CASES"] ?? "200");
const OPENING = { env: hostEnv(), model: { provider: "test", modelId: "test" } };

type Sent = { readonly id: string; readonly key: string; readonly text: string; readonly tokens: number };

class Provider {
  run: Run;
  nowMs = 1_000_000;
  readonly sent: Sent[] = [];
  readonly rounds: Record<string, Round> = {};
  readonly receipts: Receipt[] = [];
  #commands = 0;

  constructor(graph: JsonObject) {
    const door = open(graph, { ...OPENING, runDir: "/tmp/weef-consolidate-retry" }, this.host);
    assert.ok("run" in door, "refused" in door ? JSON.stringify(door.refused) : "");
    this.run = door.run;
    this.#settle();
  }

  get host(): Host { return { nowMs: this.nowMs, draw: () => 0, files: NO_FILES }; }
  get view() { return view(this.run); }
  get atWork(): readonly string[] { return want(this.run).prompts.map(({ key }) => key); }
  get prompts() { return want(this.run).prompts; }

  /** Ends the prompt under that key: with an answer, or with a death. Metered whatever it did. */
  end(key: string, how: JsonValue | "dies", tokens: number): void {
    const prompt = want(this.run).prompts.find((one) => one.key === key);
    assert.ok(prompt !== undefined, `${key} is not at work, but ${this.atWork.join(" ")}`);
    const sent = this.sent.find((one) => one.id === prompt.id);
    assert.ok(sent !== undefined && this.rounds[prompt.id]?.state !== "ended", `${key} was never recorded as sent`);
    this.paid += tokens;
    this.rounds[prompt.id] = how === "dies"
      ? { state: "ended", turns: sentTurns(tokens, "no"), endedAtMs: this.nowMs, death: { kind: "exit", code: 1, capture: "it broke" } }
      : { state: "ended", turns: sentTurns(tokens, answerFence(how)), endedAtMs: this.nowMs };
    this.#settle();
  }

  tell(command: Command extends infer C ? C extends Command ? Omit<C, "id"> : never : never): Receipt {
    this.#commands += 1;
    const whole = { ...command, id: `c${String(this.#commands)}` } as Command;
    this.#settle([whole]);
    const receipt = this.run.receipts?.[whole.id] as Receipt;
    this.receipts.push(receipt);
    return receipt;
  }

  amend(change: (graph: { nodes: Record<string, JsonValue>[] }) => void, accept?: readonly string[]): Receipt {
    const graph = structuredClone(this.run.launch.graph) as unknown as { nodes: Record<string, JsonValue>[] };
    change(graph);
    const door = amendment(this.run, graph, { env: OPENING.env });
    assert.ok("launch" in door, "refused" in door ? JSON.stringify(door.refused) : "");
    return this.tell({ do: "amend", launch: door.launch, ...(accept === undefined ? {} : { accept }) });
  }

  /** What every prompt that was answered or died was metered, once each. A prompt still at work is counted when it ends. */
  paid = 0;

  #settle(commands: readonly Command[] = []): void {
    let told = commands;
    for (let wakes = 0; ; wakes += 1) {
      assert.ok(wakes < 100, "the run never settles");
      for (const prompt of want(this.run).prompts) {
        if (this.sent.some(({ id }) => id === prompt.id)) continue;
        const tokens = 10 + (this.sent.length % 3);
        this.sent.push({ id: prompt.id, key: prompt.key, text: prompt.text, tokens });
        this.rounds[prompt.id] ??= { state: "running", turns: [] };
      }
      const before = JSON.stringify(this.run);
      this.nowMs += 1;
      this.run = JSON.parse(JSON.stringify(tell(this.run, told, { rounds: this.rounds }, this.host))) as Run;
      told = [];
      if (JSON.stringify(this.run) === before) return;
    }
  }
}

function sentTurns(tokens: number, text: string) {
  return spoke(text).map((turn) => ({ ...turn, inputTokens: tokens }));
}

type Fold = { readonly index: number; readonly gen: number };

/** The rows of the batch prompt a batch was given: which item, and which of its answers. */
function rowsOf(text: string): readonly Fold[] | undefined {
  const at = text.indexOf("## Batch ");
  const from = at < 0 ? -1 : text.indexOf("```json\n", at);
  const to = from < 0 ? -1 : text.indexOf("\n```", from);
  if (at < 0 || from < 0 || to < 0) return undefined;
  const rows = JSON.parse(text.slice(from + "```json\n".length, to)) as { readonly index: number; readonly output?: { readonly gen?: number } }[];
  return rows.map((row) => ({ index: row.index, gen: row.output?.gen ?? 0 }));
}

test("a consolidate step over random commands spends what it was asked for and ends without an edit", () => {
  const seen = { retried: 0, whole: 0, stopped: 0, amended: 0, edited: 0, killed: 0, foldedAgain: 0, batches: 0 };
  for (let nth = 0; nth < CASES; nth += 1) {
    const seed = (SEED + nth * 7919) >>> 0;
    runCase(seed, `GAUNTLET_SEED=${String(seed)} GAUNTLET_CASES=1`);
  }
  if (CASES >= 200) for (const [kind, times] of Object.entries(seen)) assert.ok(times > 0, `no case ever had: ${kind}`);
  return;

  function runCase(seed: number, where: string): void {
    const r = rng(seed);
    const items = Array.from({ length: 2 + r.int(4) }, (_v, at) => `i${String(at)}`);
    const batch = 1 + r.int(Math.min(3, items.length));
    const graph: JsonObject = {
      name: "fold", nodes: [
        { id: "fan", type: "agent", goal: "do {item}", fanout: { goal: "do {item}", items, quorum_mode: "all" } },
        agent("fold", { after: ["fan"], consolidate: { from: "fan", batch } }),
        agent("side"),
      ], result: "side",
    };
    const world = new Provider(graph);
    const gens = new Map<number, number>();
    /** Every (item, answer) a batch was asked to fold, and how many batches folded it. */
    const folded = new Map<string, number>();
    let allowed = 1;
    let fits = 0;

    const fold = (text: string): void => {
      const rows = rowsOf(text);
      if (rows === undefined) return;
      for (const { index, gen } of rows) {
        const key = `${String(index)}@${String(gen)}`;
        folded.set(key, (folded.get(key) ?? 0) + 1);
        if ((folded.get(key) ?? 0) > 1) seen.foldedAgain += 1;
        assert.ok((folded.get(key) ?? 0) <= allowed, `${where}: item ${String(index)}'s answer ${String(gen)} was folded by batch ${String(folded.get(key))}, and only ${String(allowed)} may`);
        fits += 1;
      }
    };

    for (let acts = 0; acts < 24; acts += 1) {
      const down = r.chance(0.45);
      const at = world.atWork;
      const what = r.int(10);
      const pick = at.length === 0 ? undefined : r.pick([...at]);
      if (pick !== undefined && what < 5) {
        const prompt = world.prompts.find(({ key }) => key === pick);
        const text = prompt?.text ?? "";
        if (pick.startsWith("fan#")) {
          const index = Number(pick.slice("fan#".length).split("@")[0]);
          const gen = (gens.get(index) ?? 0) + 1;
          if (down) world.end(pick, "dies", 5);
          else { gens.set(index, gen); world.end(pick, { to: text, gen }, 5); }
        } else if (pick.startsWith("fold#")) {
          if (down) world.end(pick, "dies", 7);
          else { fold(text); world.end(pick, { consolidated: 1 }, 7); }
        } else world.end(pick, down ? "dies" : { ok: 1 }, 3);
      } else if (what === 5 && world.run.ended === undefined) {
        const receipt = world.tell({ do: "kill", step: r.pick(["fold", "fan", "side"]) });
        if (!("refused" in receipt)) seen.killed += 1;
      } else if (what === 6 && world.run.ended === undefined) {
        const receipt = world.tell({ do: "stop" });
        if ("refused" in receipt) continue;
        seen.stopped += 1;
      } else if (what === 7) {
        const receipt = world.tell({ do: "retry" });
        if ("again" in receipt) { seen.retried += 1; allowed += 1; }
      } else if (what === 8) {
        const receipt = world.tell({ do: "retry", whole: true });
        if ("again" in receipt) { seen.whole += 1; allowed += 1; }
      } else if (what === 9) {
        const edit = r.int(3);
        const receipt = edit === 0
          ? world.amend(() => {})
          : world.amend((g) => { goalOf(g, edit === 1 ? "fold" : "side"); }, ["fold", "side"]);
        if ("refused" in receipt) continue;
        if (edit === 0) seen.amended += 1;
        else {
          if (edit === 1) allowed += 1;
          seen.edited += 1;
        }
      } else if (pick !== undefined) {
        if (down) world.end(pick, "dies", 4); else world.end(pick, { ok: 1 }, 4);
      }
      if (world.atWork.length === 0 && world.run.ended !== undefined) {
        assert.equal(world.view.spend ?? 0, world.paid, `${where}: the run says it spent ${String(world.view.spend)} where it was asked ${String(world.paid)}`);
      }
    }

    // The provider is back: an owner who only answers, retries and amends without a change brings the run to its end.
    for (let tries = 0; tries < 12; tries += 1) {
      for (const key of [...world.atWork]) {
        const prompt = world.prompts.find(({ key: one }) => one === key);
        const text = prompt?.text ?? "";
        if (key.startsWith("fan#")) {
          const index = Number(key.slice("fan#".length).split("@")[0]);
          const gen = (gens.get(index) ?? 0) + 1;
          gens.set(index, gen);
          world.end(key, { to: text, gen }, 5);
        } else if (key.startsWith("fold#")) {
          fold(text);
          world.end(key, { consolidated: 1 }, 7);
        } else world.end(key, { ok: 1 }, 3);
      }
      if (world.run.ended === undefined) continue;
      if (world.run.ended.verdict === "done") break;
      if (world.run.ended.verdict === "stopped") { world.amend(() => {}); seen.amended += 1; continue; }
      if (world.run.ended.verdict === "failed" && !("refused" in world.tell({ do: "retry" }))) { seen.retried += 1; continue; }
      assert.fail(`${where}: a run with its provider back ended ${world.run.ended.verdict} and nothing more could be done`);
    }
    assert.equal(world.run.ended?.verdict, "done", `${where}: the run did not end done`);
    assert.equal(world.view.spend ?? 0, world.paid, `${where}: the run says it spent ${String(world.view.spend)} where it was asked ${String(world.paid)}`);
    if (fits > 0) seen.batches += 1;
  }

  function goalOf(graph: { nodes: Record<string, JsonValue>[] }, id: string): void {
    const node = graph.nodes.find((one) => one["id"] === id) as Record<string, JsonValue>;
    node["goal"] = `${String(node["goal"])}, edited`;
  }
});
