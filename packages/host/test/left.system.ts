// Real `weef` processes under any order of driver deaths and stops: a driver that dies between the end of a round and
// the end of what it left, and a stop at that moment. Once a stop is answered, no background command of the run is at
// work, or the reply and status name it; and when the run is over and its drivers are gone nothing is left at work.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PlatformAdapter, RuntimeAdapter } from "@anomaly/tear/host/system";
import { assert, choice, g, generated, test, type Choice, type Gen, type ProcessHost } from "@anomaly/tear/mbt";
import { look } from "../src/processes.ts";
import { bareEnv } from "./support/env.ts";
import { processes, sleep } from "./support/procs.ts";

const LAST_STEP = 7;
/** Past the last commit that one process makes here, so a death can land on each of them or on none. */
const COMMITS = 10;
/** Under tear's own limit for a call, so a command that hangs is a failed law and not a lost host. */
const PATIENCE_MS = 9000;
const GRAPH = { name: "left", result: "a", nodes: [{ id: "a", type: "agent", goal: "answer" }, { id: "c", type: "agent", goal: "answer" }] };
const SCRIPT = { "a#0": { waitsFor: "never", background: "exec sleep 301" }, "c#0": { says: { ok: true }, background: "exec sleep 302" } };

type Dies = { readonly dies?: { readonly at: number; readonly after: boolean } };
type Command =
  | { readonly op: "run" }
  | { readonly op: "stop" }
  | { readonly op: "wait" }
  | { readonly op: "tick" }
  | { readonly op: "kill" };
type Act = (Command & Dies) | { readonly op: "finish" };
type End = { readonly how: "exit" | "killed" | "hung"; readonly code: number | null; readonly out: string; readonly err: string; readonly ms?: number; readonly left?: number };
type Row = { readonly pid: number };
type Snap = {
  readonly run: string | undefined;
  readonly status: string | undefined;
  readonly live: number;
  readonly atWork: readonly string[];
  readonly named: readonly string[];
  readonly stopCode: number | null | undefined;
  readonly left: number;
  readonly rows: number;
  readonly drivers: number;
  readonly agents: number;
};
const OVER = new Set(["stopped", "done", "failed", "partial"]);

class Home {
  readonly dir = mkdtempSync(join(tmpdir(), "weef-left-"));
  readonly graph = join(this.dir, "graph.json");
  readonly script = join(this.dir, "script.json");
  stopCode: number | null | undefined = undefined;
  named: string[] = [];

  constructor() {
    writeFileSync(join(this.dir, "config.json"), JSON.stringify({ harnesses: { left: { module: join(import.meta.dirname, "support/left-adapter.ts") } }, seats: 0 }));
    writeFileSync(this.graph, JSON.stringify(GRAPH));
    writeFileSync(this.script, JSON.stringify(SCRIPT));
  }

  weef(args: readonly string[], act: Dies = {}): Promise<End> {
    const env = {
      ...bareEnv(), WEEF_HOME: this.dir, WEEF_STANDIN: this.script, TALKER_HOME: this.dir, LEFT_MS: "1200",
      ...(act.dies === undefined ? {} : { BUN_OPTIONS: `--preload ${join(import.meta.dirname, "support/die-at-commit.mjs")}`, WEEF_DIE_AT: String(act.dies.at), WEEF_DIE_AFTER: act.dies.after ? "1" : "0" }),
    };
    return new Promise((done) => {
      const child = spawn(process.execPath, [join(import.meta.dirname, "../src/cli.ts"), ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
      const text = { out: "", err: "" };
      let hung = false;
      const patience = setTimeout(() => { hung = true; child.kill("SIGKILL"); }, PATIENCE_MS);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { text.out += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { text.err += chunk; });
      child.once("close", (code, signal) => { clearTimeout(patience); done({ how: hung ? "hung" : signal === null ? "exit" : "killed", code, ...text }); });
    });
  }

  runId(): string | undefined {
    const root = join(this.dir, "runs");
    return existsSync(root) ? readdirSync(root).filter((name) => !name.endsWith(".new"))[0] : undefined;
  }

  drivers(): readonly number[] {
    const run = this.runId();
    return run === undefined ? [] : processes((args) => args.includes("drive") && args.includes(run));
  }

  agents(): readonly number[] {
    return processes((args) => args.some((arg) => arg.startsWith(join(this.dir, "runs")) && arg.includes("/rounds/")));
  }

  rows(): readonly Row[] {
    const file = join(this.dir, "background.jsonl");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Row) : [];
  }

  live(): number {
    return this.rows().filter((row) => look().startOf(row.pid) !== undefined).length;
  }

  /** Round folders that still carry a `left` file. */
  left(): number {
    const run = this.runId();
    const root = run === undefined ? undefined : join(this.dir, "runs", run, "rounds");
    return root !== undefined && existsSync(root) ? readdirSync(root).filter((name) => existsSync(join(root, name, "left"))).length : 0;
  }

  async status(): Promise<string | undefined> {
    const run = this.runId();
    if (run === undefined) return undefined;
    const seen = await this.weef(["status", run]);
    return seen.code === 0 && seen.out !== "" ? (JSON.parse(seen.out) as { readonly status: string }).status : `unreadable: ${seen.err}`;
  }

  async command(act: Act): Promise<unknown> {
    const run = this.runId() ?? "none";
    if (act.op === "run") return await this.weef(["run", this.graph], act);
    if (act.op === "kill") {
      for (const pid of this.drivers()) try { process.kill(pid, "SIGKILL"); } catch { /* It was over by then. */ }
      return { killed: true };
    }
    if (act.op === "stop") {
      const began = Date.now();
      const end = await this.weef(["stop", run], act);
      const out = end.out === "" ? undefined : (JSON.parse(end.out) as { readonly atWork?: readonly { readonly step: string }[] });
      this.stopCode = end.code;
      this.named = (out?.atWork ?? []).map((one) => one.step);
      return { ...end, ms: Date.now() - began, left: this.agents().length };
    }
    if (act.op === "wait") return await this.weef(["wait", run, "--timeout", "1"]);
    if (act.op === "tick") return await this.weef(["tick"]);
    return await this.finish();
  }

  async finish(): Promise<string> {
    const run = this.runId();
    if (run !== undefined) {
      for (let tries = 0; tries < 8; tries += 1) {
        const status = await this.status();
        if (status !== undefined && OVER.has(status)) break;
        if (status === "interrupted" || (status ?? "").startsWith("unreadable")) await this.weef(["tick"]);
        else await this.weef(["stop", run]);
        await sleep(100);
      }
      const status = await this.status();
      if (status === undefined || !OVER.has(status)) return `the run is ${String(status)}`;
      for (let tries = 0; tries < 80 && this.drivers().length > 0; tries += 1) await sleep(50);
    }
    for (let tries = 0; tries < 40 && this.agents().length > 0; tries += 1) await sleep(50);
    const live = this.live();
    if (live > 0) return `${String(live)} background commands are still at work`;
    if (run !== undefined) {
      const seen = await this.weef(["status", run]);
      const atWork = seen.code === 0 && seen.out !== "" ? (JSON.parse(seen.out) as { readonly atWork?: readonly unknown[] }).atWork ?? [] : [];
      if (atWork.length > 0) return `status still names ${String(atWork.length)} steps at work`;
    }
    return "done";
  }

  async look(): Promise<Snap> {
    const run = this.runId();
    const seen = run === undefined ? undefined : await this.weef(["status", run]);
    const out = seen === undefined || seen.code !== 0 || seen.out === "" ? undefined
      : (JSON.parse(seen.out) as { readonly status: string; readonly atWork?: readonly { readonly step: string }[] });
    return {
      run,
      status: out?.status ?? (seen === undefined ? undefined : `unreadable: ${seen.err}`),
      live: this.live(),
      atWork: (out?.atWork ?? []).map((one) => one.step),
      named: [...this.named],
      stopCode: this.stopCode,
      left: this.left(),
      rows: this.rows().length,
      drivers: this.drivers().length,
      agents: this.agents().length,
    };
  }

  close(): void {
    for (const row of this.rows()) try { process.kill(-row.pid, "SIGKILL"); } catch { try { process.kill(row.pid, "SIGKILL"); } catch { /* gone */ } }
    for (const pid of [...this.drivers(), ...this.agents().map((leader) => -leader)]) try { process.kill(pid, "SIGKILL"); } catch { /* It was over by then. */ }
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** A tear host that patches nothing: every act is over when it returns, and the processes it leaves are the thing under test. */
function homeHost(): ProcessHost {
  let home: Home | undefined;
  const opened = (): Home => { if (home === undefined) throw new Error("no trial is open"); return home; };
  const close = async (): Promise<void> => { home?.close(); home = undefined; };
  const noLog = (): ReturnType<RuntimeAdapter["drainDecisions"]> => ({ decisions: [] });
  const platform: PlatformAdapter = {
    nodes: () => [{ name: "weef" }], open: async () => { await close(); home = new Home(); },
    act: async (_, act) => ({ kind: "done", result: await opened().command(act as Act) }), observe: async () => await opened().look(),
    close, deliver: async () => {}, quiet: () => true, evict: () => {}, drainOut: () => [], drainEvents: () => [], drainNodes: () => [], drainDecisions: noLog,
  };
  const runtime: RuntimeAdapter = { install: () => {}, begin: () => {}, drainDecisions: noLog, run: async (_, invoke) => ({ done: true, value: await invoke() }), quiet: () => ({ idle: true, nextTimerNs: null }) };
  return { nodes: ["weef"], platform, runtime, ring2Only: true };
}

type Sent = { readonly weef: Act };
const send = (act: Act, weight: number): Choice<Sent> => choice<Sent>({ weef: act }, weight);
const sendDying = (command: Command, weight: number): Choice<Sent> => generated<Sent>(`${command.op} dying`,
  g.object({ weef: g.object({ ...command, dies: g.object({ at: g.int(1, COMMITS), after: g.bool() }) }) as Gen<Act> }), weight);

export default test<Sent>({
  id: "left",
  description: "a driver that dies between the end of a round and the end of what it left, and a stop at that moment, under any order of stops, kills and ticks",
  maxSteps: LAST_STEP + 1,
  hosts: { weef: homeHost() },
  choices: (w): Choice<Sent>[] => {
    if (w.step > LAST_STEP) return [];
    if (w.step === LAST_STEP) return [send({ op: "finish" }, 1)];
    const { run, status, left, drivers } = w.snapshots["weef"] as Snap;
    if (run === undefined) return [send({ op: "run" }, 3), sendDying({ op: "run" }, 4), send({ op: "finish" }, 1)];
    // A round that still carries `left` is being ended: kill its driver in that moment, or take it up.
    if (left > 0 && drivers > 0) return [send({ op: "kill" }, 10), send({ op: "wait" }, 1), send({ op: "finish" }, 1)];
    if (left > 0) return [send({ op: "tick" }, 6), send({ op: "stop" }, 2), send({ op: "finish" }, 2)];
    if (status !== undefined && OVER.has(status)) return [send({ op: "tick" }, 1), send({ op: "kill" }, 1), send({ op: "finish" }, 2)];
    return [
      send({ op: "stop" }, 4),
      // The client that sent the stop dies once the store has it; a driver carries it out behind it.
      choice<Sent>({ weef: { op: "stop", dies: { at: 1, after: true } } }, 4),
      sendDying({ op: "stop" }, 2),
      send({ op: "kill" }, 3), send({ op: "tick" }, 2), send({ op: "wait" }, 2),
      send({ op: "finish" }, 2),
    ];
  },
  reply: (_, { action }, reply) => {
    const act = action as Act;
    if (act.op === "finish") { assert(reply === "done", "always-finishes", String(reply)); return; }
    if (act.op === "kill") return;
    const end = reply as End;
    const heard = `${JSON.stringify(act)} ended ${end.how} ${String(end.code)}: ${end.err}${end.out}`;
    const isDying = "dies" in act;
    assert(end.how !== "hung", "never-hangs", heard);
    if (end.how === "killed") assert(isDying, "dies-only-when-killed", heard);
    if (end.how !== "exit") return;
    if (act.op === "run") { assert(end.code === 0 && end.out !== "", "run-starts", heard); return; }
    if (act.op === "wait") { assert(end.code === 0 || end.code === 1 || end.code === 4, "does-what-it-says", heard); return; }
    if (act.op === "tick") { assert(end.code === 0 || end.code === 4, "does-what-it-says", heard); return; }
    assert(end.code === 0 || end.code === 3 || end.code === 4, "does-what-it-says", heard);
    if (end.code === 0) assert((end.left ?? 0) === 0, "a-stopped-run-is-quiet", `${String(end.left)} agents are at work`);
    assert((end.ms ?? 0) < PATIENCE_MS, "stop-does-not-wait-for-the-question", `${String(end.ms)} ms`);
  },
  check: (w) => {
    const { status, live, atWork, named, stopCode } = w.snapshots["weef"] as Snap;
    assert(!(status ?? "").startsWith("unreadable"), "always-readable", String(status));
    if (stopCode === 0 && live > 0) {
      assert(named.length > 0, "the-reply-names-what-is-left", `${String(live)} commands at work, nothing named`);
      assert(atWork.length > 0, "status-names-what-is-left", `${String(live)} commands at work, status names nothing`);
    }
  },
});
