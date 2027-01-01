// Random histories of a run whose agents are told texts. The test is their harness, so it knows what each model was shown and when, by the
// words of the texts and never by a mark. `status` calls no text read that no model saw and none unread that one did, and says `unknown`
// only where its harness keeps no books or an older weef sent the text.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { amendment, hostEnv, localFiles, next, open, tell, view, want, type Command, type Prompt, type Round } from "@weefco/weef-core";
import { rng, type Rng } from "../../core/test/support/gen.ts";
import type { Adapter } from "../src/adapter.ts";
import { noteOf } from "../src/notes.ts";
import { roundsIn } from "../src/rounds.ts";
import { withTexts } from "../src/steer.ts";
import { createStore, openStore } from "../src/store.ts";
import { perform } from "../src/verbs.ts";
import withBooks from "./support/oracle-adapter.ts";
import withoutBooks from "./support/oracle-no-read-adapter.ts";
import withoutTalk from "./support/oracle-no-talk-adapter.ts";

const SEED = Number(process.env["GAUNTLET_SEED"] ?? "20270101") >>> 0;
const CASES = Number(process.env["GAUNTLET_CASES"] ?? (process.env["GAUNTLET_DEEP"] === "1" ? 400 : 40));
const HARNESSES: readonly (readonly [string, Adapter])[] = [["oracle-adapter.ts", withBooks], ["oracle-no-read-adapter.ts", withoutBooks], ["oracle-no-talk-adapter.ts", withoutTalk]];
const ID = "told";
const GOOD = "```json\n{\"n\": 1}\n```";
const how = { schema: { type: "object", required: ["n"], properties: { n: { type: "integer" } } }, retry: { transient: 1, bounded: 1 } };
const GRAPH = { name: ID, nodes: [
  { id: "a", type: "agent", goal: "Do a.", ...how },
  { id: "b", type: "agent", goal: "Do b.", after: ["a"], ...how },
  { id: "f", type: "agent", goal: "Do {item}.", after: ["a"], fanout: { items: ["x", "y"] }, ...how },
] };

type Row = { readonly role: "user" | "assistant"; readonly text: string };
type Work = { readonly id: string; readonly key: string; readonly dir: string; readonly session: string; readonly rows: Row[]; readonly printed: object[]; readonly carries: readonly Fact[] };
/** What is so of one text for one agent. `old`: an older weef sent it. `live`: it came while the agent was at work. `seen`: a model that had it before it
 *  began a reply. `later`: a reply began after it was sent, whatever that model had before it. `sure`: the prompt that had its mark was replied to.
 *  `open`: the rounds since then that have not said how they ended, so a reply may have begun in them. */
type Fact = { readonly nth: number; readonly agent: string; old: boolean; live: boolean; seen: boolean; later: boolean; sure: boolean; readonly open: Set<string> };
type Counts = Record<"read" | "unread" | "unknown" | "waitsAgain" | "compactedTwice" | "brokeOff", number>;

/** The agent of a key in each of its lives. */
const agentOf = (key: string): string => key.replace(/@\d+$/u, "");

/** The end of a conversation once more, behind it: from its last reply on, or from the message before that reply when nothing was said since.
 *  The newest message has the summary in front or behind it, in place of an earlier one, or is as it was. */
function compact(rows: Row[], form: "same" | "front" | "behind", nth: number): void {
  const from = Math.min(...(["user", "assistant"] as const).map((role) => rows.findLastIndex((row) => row.role === role)).filter((at) => at >= 0));
  const tail = rows.slice(from);
  const newest = tail.findLastIndex(({ role }) => role === "user");
  rows.push(...tail.map((row, at) => {
    if (at !== newest || form === "same") return row;
    const own = row.text.replace(/^SUMMARY \d+\n\n|\n\nSUMMARY \d+$/gu, "");
    return { ...row, text: form === "front" ? `SUMMARY ${String(nth)}\n\n${own}` : `${own}\n\nSUMMARY ${String(nth)}` };
  }));
}

async function history(r: Rng, home: string, what: string, counts: Counts): Promise<void> {
  const [module, adapter] = r.pick(HARNESSES);
  const hasBooks = adapter.talk?.read !== undefined;
  mkdirSync(join(home, "oracle"), { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify({ harnesses: { oracle: { module: join(import.meta.dirname, "support", module) } } }));
  const dir = join(home, "runs", ID);
  const env = hostEnv();
  const files = localFiles(join(dir, "run"));
  let nowMs = Date.now();
  const host = () => ({ nowMs, draw: () => 0, files });
  const opened = open(GRAPH, { env, runDir: join(dir, "run"), model: { provider: "p", modelId: "m" } }, host());
  assert.ok("run" in opened, JSON.stringify(opened));
  let { run } = opened;
  createStore(dir, { harness: "oracle", depth: 1, createdAtMs: nowMs }, run, []);
  const db = new DatabaseSync(join(dir, "run.sqlite"), { timeout: 10_000 });

  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const store = yield* openStore(dir);
    yield* Effect.promise(async () => {
      const harness = roundsIn(join(dir, "rounds"), adapter, [], () => ({}));
      const machine = () => ({ ...host(), resumes: harness.resumes });
      const rounds: Record<string, Round> = {};
      const working = new Map<string, Work>();
      const talks = new Map<string, Row[]>();
      /** The session that a key goes on in: the last one with a turn of its model. */
      const goesOn = new Map<string, string>();
      const texts: { readonly nth: number; readonly step: string; readonly body: string }[] = [];
      const facts: Fact[] = [];
      const factOf = (nth: number, key: string): Fact => {
        const agent = agentOf(key);
        const known = facts.find((one) => one.nth === nth && one.agent === agent);
        if (known !== undefined) return known;
        facts.push({ nth, agent, old: false, live: false, seen: false, later: false, sure: false, open: new Set() });
        return facts.at(-1) as Fact;
      };
      const textsIn = (said: string) => texts.filter(({ body }) => said.includes(body));
      let sent = 0;
      let summaries = 0;

      const print = (work: Work, ...lines: readonly object[]): void => {
        work.printed.push(...lines);
        if (lines.some((line) => "text" in line)) goesOn.set(work.key, work.session);
        writeFileSync(join(work.dir, "stdout"), work.printed.map((line) => `${JSON.stringify(line)}\n`).join(""));
      };
      /** The model has all of its conversation before it when it begins a reply. */
      const reply = (work: Work, isWhole = true): void => {
        for (const fact of facts) if (fact.agent === agentOf(work.key)) fact.later = true;
        for (const { role, text } of work.rows) if (role === "user") for (const { nth } of textsIn(text)) factOf(nth, work.key).seen = true;
        if (isWhole) for (const fact of work.carries) fact.sure = true;
        work.rows.push({ role: "assistant", text: "ok" });
      };
      const over = async (work: Work, exit?: number): Promise<void> => {
        working.delete(work.id);
        if (exit !== undefined) {
          writeFileSync(join(work.dir, "exit"), String(exit));
          for (const { open } of facts) open.delete(work.id);
        }
        const end = await harness.rejoin()[work.id]?.ended;
        assert.ok(end !== undefined);
        rounds[work.id] = { ...end, state: "ended", endedAtMs: nowMs };
      };
      const begin = async (prompt: Prompt): Promise<void> => {
        const session = harness.isNew(prompt) ? `s${String(talks.size)}` : goesOn.get(prompt.key);
        assert.ok(session !== undefined, `${what}: ${prompt.key} goes on in no session`);
        const isOld = r.chance(0.15);
        const out = withTexts(prompt, store, harness.isNew(prompt), ID);
        const text = isOld ? out.text.replace(/^- \[note \d+ [0-9a-f]{6}\] /gmu, "- ") : out.text;
        const rows = talks.get(session) ?? [];
        talks.set(session, rows);
        const carried = textsIn(text).map(({ nth }) => factOf(nth, prompt.key));
        if (isOld) for (const fact of carried) fact.old = true;
        const work: Work = { id: prompt.id, key: prompt.key, dir: harness.dirOf(prompt.id), session, rows, printed: [], carries: isOld ? [] : carried };
        mkdirSync(work.dir, { recursive: true });
        sent += 1;
        writeFileSync(join(work.dir, "prompt.json"), JSON.stringify({ ...out, text, nth: sent }));
        writeFileSync(join(work.dir, "pid"), "none");
        for (const { agent, open } of facts) if (agent === agentOf(prompt.key)) open.add(prompt.id);
        rounds[prompt.id] = { state: "running", sentAtMs: nowMs, turns: [] };
        working.set(prompt.id, work);
        print(work, { type: "session", id: session });
        // A prompt that is refused is in no conversation, and its harness has no turn for it.
        if (r.chance(goesOn.has(prompt.key) && carried.length > 0 ? 0.3 : 0.1)) { print(work, { type: "end", error: "Connection error." }); await over(work, 1); } else rows.push({ role: "user", text });
      };
      /** Starts what the run wants, and lets the time pass that it waits for. */
      const settle = async (): Promise<void> => {
        for (let wakes = 0; wakes < 60; wakes += 1) {
          run = next(run, { rounds }, machine());
          const { prompts, wakeAtMs } = want(run);
          for (const id of working.keys()) if (!prompts.some((one) => one.id === id)) working.delete(id);
          const fresh = prompts.filter(({ id }) => rounds[id] === undefined);
          for (const prompt of fresh) await begin(prompt);
          if (fresh.length > 0) continue;
          if (working.size > 0 || run.ended !== undefined) return;
          nowMs = Math.max(nowMs + 1, wakeAtMs ?? 0);
        }
        assert.fail(`${what}: the run does not settle`);
      };
      const act = async (work: Work): Promise<void> => {
        const does = r.pick(["call", "call", "compact", "compact", "compact", "good", "good", "good", "bad", "break", "fail", "die"] as const);
        const hasTurn = r.chance(0.5);
        const error = "Connection error.";
        if (does === "call") { reply(work); print(work, { type: "reply", text: "", tool: true }); }
        else if (does === "compact") for (let times = 1 + r.int(3); times > 0; times -= 1) { summaries += 1; compact(work.rows, r.pick(["same", "front", "behind"]), summaries); }
        else if (does === "good" || does === "bad") { reply(work); print(work, { type: "reply", text: does === "good" ? GOOD : "ok" }, { type: "end" }); await over(work, 0); }
        else if (does === "break") { counts.brokeOff += 1; reply(work, false); print(work, ...(hasTurn ? [{ type: "reply", text: "o" }, { type: "end", error }] : [{ type: "end", error, broke: true }])); await over(work, 1); }
        else if (does === "fail") { print(work, ...(hasTurn ? [{ type: "reply", text: "" }] : []), { type: "end", error }); await over(work, 1); }
        else {
          // Somebody kills it, or its time is over, and it may be in the middle of a reply.
          if (r.chance(0.5)) { counts.brokeOff += 1; reply(work, false); }
          await over(work);
        }
      };
      const steer = (step: string): void => {
        const body = `t${String(texts.length + 1)}: use the small font${r.chance(0.3) ? "\n- and no colour" : ""}`;
        const { text: nth } = Result.getOrThrow(store.keepText(step, body, () => Result.succeed(undefined)));
        texts.push({ nth, step, body });
        for (const { key, rows } of [...working.values()].filter((one) => one.key.startsWith(`${step}#`))) {
          if (adapter.talk === undefined || r.chance(0.2)) continue;
          const isOld = r.chance(0.15);
          if (isOld) db.prepare("INSERT INTO had VALUES (?, ?, 'live')").run(nth, key);
          else store.markHad(nth, key);
          rows.push({ role: "user", text: isOld ? body : `${noteOf(nth, body, ID)} ${body}` });
          Object.assign(factOf(nth, key), { live: true, ...(isOld ? { old: true } : {}) });
        }
      };
      const told = (command: Record<string, unknown>): void => {
        run = tell(run, [{ id: `c${String(Object.keys(run.receipts ?? {}).length)}`, ...command } as Command], { rounds }, machine());
      };
      const amend = (): void => {
        const graph = structuredClone(run.launch.graph) as unknown as { nodes: [{ goal: string }, object, { fanout: { items: readonly string[] } }] };
        graph.nodes[0].goal += " Again.";
        if (r.chance(0.4)) graph.nodes[2].fanout.items = r.pick([["z"], ["y", "x"], ["v", "w", "z"]]);
        const door = amendment(run, graph, { env });
        assert.ok("launch" in door, JSON.stringify(door));
        told({ do: "amend", launch: door.launch, accept: ["a", "b", "f"] });
      };
      const check = async (): Promise<void> => {
        store.save(run);
        writeFileSync(join(home, "oracle", "messages.jsonl"), [...talks].flatMap(([session, rows]) => rows.map((row) => `${JSON.stringify({ session, ...row })}\n`)).join(""));
        const { said } = await Effect.runPromise(perform({ action: "status", run: ID }, {} as never));
        const shown = (said as { readonly steps: Readonly<Record<string, { readonly unread?: readonly { readonly text: string; readonly fate: string; readonly items?: readonly number[] }[] }>> }).steps;
        for (const { id, items } of view(run).steps) for (const { nth, body } of texts.filter(({ step }) => step === id)) {
          const line = shown[id]?.unread?.find(({ text }) => text === body);
          const where = `${what}, ${module}, ${JSON.stringify(body)} in ${id}: ${JSON.stringify(line)}`;
          const its = facts.filter((one) => one.nth === nth);
          const agents = items === undefined ? [{ index: undefined, its }] : items.map(({ index }) => ({ index, its: its.filter(({ agent }) => agent === `${id}#${String(index)}`) }));
          const isSo = (one: (typeof agents)[number], name: "old" | "live" | "seen" | "later" | "sure"): boolean => one.its.some((fact) => fact[name]);
          const mayNotKnow = (one: (typeof agents)[number]): boolean => isSo(one, "old") || (!hasBooks && (isSo(one, "live") || isSo(one, "later") || one.its.some(({ open }) => open.size > 0)));
          const missed = agents.filter(({ index }) => line !== undefined && (index === undefined || line.items?.includes(index)));
          for (const one of agents) {
            if (!missed.includes(one)) assert.ok(isSo(one, "seen"), `read, and no model saw it: ${where}`);
            else assert.ok(!isSo(one, "sure") && (!isSo(one, "seen") || (mayNotKnow(one) && line?.fate === "unknown")), `not read, and a model saw it: ${where}`);
          }
          if (line?.fate === "unknown") assert.ok(missed.some(mayNotKnow), `not known without a reason: ${where}`);
          counts[(line?.fate ?? "read") as "read" | "unread" | "unknown"] += 1;
          if (id === "f" && items === undefined && isSo({ index: undefined, its }, "seen")) counts.waitsAgain += 1;
          if (hasBooks && line?.fate === "unread" && [...talks.values()].some((rows) => rows.filter(({ text }) => text.includes(body)).length > 2)) counts.compactedTwice += 1;
        }
      };

      let again = 0;
      for (let turns = 0; turns < 40; turns += 1) {
        await settle();
        if (r.chance(0.35)) await check();
        if (run.ended !== undefined) {
          if (again === 2) break;
          again += 1;
          if (run.ended.verdict === "failed" && r.chance(0.3)) told({ do: "retry" }); else amend();
          continue;
        }
        const startable = view(run).steps.filter(({ state }) => state === "pending" || state === "running");
        if (r.chance(0.35)) steer(r.pick(startable).id);
        else await act(r.pick([...working.values()]));
      }
      await settle();
      await check();
    });
  })));
  db.close();
}

test(`whatever becomes of the texts of a run, status says only what is so (${String(CASES)} histories)`, { timeout: 120_000 + CASES * 2000 }, async (t) => {
  const before = process.env["WEEF_HOME"];
  t.after(() => { if (before === undefined) delete process.env["WEEF_HOME"]; else process.env["WEEF_HOME"] = before; });
  const counts: Counts = { read: 0, unread: 0, unknown: 0, waitsAgain: 0, compactedTwice: 0, brokeOff: 0 };
  for (let nth = 0; nth < CASES; nth += 1) {
    const seed = (SEED + nth * 7919) >>> 0;
    const home = mkdtempSync(join(tmpdir(), "weef-told-"));
    process.env["WEEF_HOME"] = home;
    await history(rng(seed), home, `GAUNTLET_SEED=${String(seed)} GAUNTLET_CASES=1`, counts);
    rmSync(home, { recursive: true, force: true });
  }
  if (CASES >= 40) assert.ok(Object.values(counts).every((count) => count > 5), JSON.stringify(counts));
});
