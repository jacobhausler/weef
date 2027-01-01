// A bounded re-drive through `weef run`: the scripted harness dies at its wall with a tool call open, or is not
// asked again, and the prompt the next round gets is read back from the run folder.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { bareEnv } from "./support/env.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "src", "cli.ts");
const SCRIPTED = join(HERE, "support", "scripted-adapter.ts");
const SESSIONLESS = join(HERE, "support", "sessionless-adapter.ts");

type Ran = { readonly code: number | null; readonly out: string; readonly err: string };

function ran(args: readonly string[], env: NodeJS.ProcessEnv, cwd: string): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000, killSignal: "SIGKILL" });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => { out += text; });
    child.stderr.setEncoding("utf8").on("data", (text: string) => { err += text; });
    child.once("error", (cause) => { resolve({ code: -1, out, err: `${err}${cause.message}` }); });
    child.once("close", (code) => { resolve({ code: code ?? -1, out, err }); });
  });
}

type During = (at: { readonly weef: (args: readonly string[]) => Promise<Ran>; readonly run: string; readonly home: string }) => Promise<void>;

/** Runs one graph over the scripted harness and returns what the run left under `WEEF_HOME`. */
async function work(graph: object, tape: object, adapter: string = SCRIPTED, during?: During) {
  const dir = mkdtempSync(join(tmpdir(), "weef-told-host-"));
  const home = join(dir, "home");
  mkdirSync(home);
  const graphFile = join(dir, "graph.json");
  const tapeFile = join(dir, "tape.json");
  writeFileSync(graphFile, JSON.stringify(graph));
  writeFileSync(tapeFile, JSON.stringify(tape));
  writeFileSync(join(home, "config.json"), JSON.stringify({ harnesses: { scripted: { module: adapter } }, seats: 0 }));
  const env: NodeJS.ProcessEnv = { ...bareEnv(), WEEF_HOME: home, WEEF_SCRIPTED: tapeFile };
  const weef = (args: readonly string[]): Promise<Ran> => ran([CLI, ...args], env, dir);
  {
    const started = await weef(["run", graphFile]);
    assert.equal(started.code, 0, started.out + started.err);
    const runId = String((JSON.parse(started.out) as { run?: unknown }).run);
    if (during !== undefined) await during({ weef, run: runId, home });
    const waited = await weef(["wait", runId]);
    const record = JSON.parse(readFileSync(join(home, "runs", runId, "run", "nodes", "a.json"), "utf8")) as Record<string, unknown>;
    const rounds = join(home, "runs", runId, "rounds");
    const names = readdirSync(rounds).sort();
    const jsonOf = (nth: string): { readonly text: string; readonly launch: { readonly workDir: string } } =>
      JSON.parse(readFileSync(join(rounds, encodeURIComponent(`a#0/${nth}`), "prompt.json"), "utf8")) as { readonly text: string; readonly launch: { readonly workDir: string } };
    const promptOf = (nth: string): string => jsonOf(nth).text;
    const sessionOf = (name: string): string | undefined => {
      const file = join(rounds, name, "stdout");
      if (!existsSync(file)) return undefined;
      const line = readFileSync(file, "utf8").split("\n").find((row) => row.includes('"type":"session"'));
      return line === undefined ? undefined : (JSON.parse(line) as { id?: string }).id;
    };
    return { dir, waited, record, names, jsonOf, promptOf, sessionOf };
  }
}

const first = "if [ ! -f ../../once ]; then touch ../../once; sleep 10; fi";

test("a wall with a command open is re-driven in the same session with a note that says why", async (t) => {
  const at = await work(
    { name: "told", nodes: [{ id: "a", type: "agent", goal: "Write the note.", timeout: 2 }] },
    { agents: { a: { tool: first, answer: { ok: true } } }, node_timeout: 20 },
  );
  t.after(() => rmSync(at.dir, { recursive: true, force: true }));
  assert.deepEqual([at.waited.code, at.record["status"], at.record["attempts"]], [0, "done", 2], JSON.stringify(at.record));
  assert.equal(at.names.length, 2);
  const second = at.promptOf("2");
  for (const said of [
    "The last round ended early: timeout after 2s (declared 2s, died at effective 2s).",
    "You have 2s again.",
    "Do not start over: continue from where you were.",
  ]) assert.ok(second.includes(said), `${JSON.stringify(said)} is missing: ${second}`);
  assert.ok(!second.includes("Write the note."), second);
  assert.equal(at.sessionOf(at.names[0] as string), at.sessionOf(at.names[1] as string), "the second round goes on in the same session");
});

test("when the second wall falls too the step ends there", async (t) => {
  const at = await work(
    { name: "told", nodes: [{ id: "a", type: "agent", goal: "Write the note.", timeout: 1 }] },
    { agents: { a: { tool: "sleep 10", answer: { ok: true } } }, node_timeout: 20 },
  );
  t.after(() => rmSync(at.dir, { recursive: true, force: true }));
  assert.deepEqual([at.waited.code, at.record["status"], at.record["error_class"], at.record["attempts"]], [1, "failed", "timeout", 2], JSON.stringify(at.record));
  assert.equal(at.names.length, 2);
  assert.ok(at.promptOf("2").includes("The last round ended early: timeout after 1s (declared 1s, died at effective 1s)."), at.promptOf("2"));
});

test("a harness that cannot resume gets a new session that names its folder and its files", async (t) => {
  const at = await work(
    { name: "told", nodes: [{ id: "a", type: "agent", goal: "Write the note.", timeout: 2 }] },
    { agents: { a: { tool: "printf hi > notes.txt; if [ ! -f ../../once ]; then touch ../../once; sleep 10; fi", answer: { ok: true } } }, node_timeout: 20 },
    SESSIONLESS,
    async ({ weef, run, home }) => {
      const rounds = join(home, "runs", run, "rounds");
      const first = join(rounds, encodeURIComponent("a#0/1"), "prompt.json");
      const stop = Date.now() + 5000;
      while (!existsSync(first) && Date.now() < stop) await new Promise((done) => setTimeout(done, 20));
      const steered = await weef(["steer", run, "a", "MARK-ONE"]);
      assert.equal(steered.code, 0, steered.out + steered.err);
    },
  );
  t.after(() => rmSync(at.dir, { recursive: true, force: true }));
  assert.deepEqual([at.waited.code, at.record["status"], at.record["attempts"]], [0, "done", 2], JSON.stringify(at.record));
  const second = at.promptOf("2");
  const { workDir } = at.jsonOf("1").launch;
  for (const said of ["This is a new session", `Your working directory is ${workDir}`, "1 file", "Write the note.", "The last round ended early: timeout after 2s (declared 2s, died at effective 2s)."]) {
    assert.ok(second.includes(said), `${JSON.stringify(said)} is missing: ${second}`);
  }
  assert.ok(second.startsWith("One rule of the step.\n\n"), `the step's rule comes first: ${second}`);
  assert.ok(second.includes("MARK-ONE"), second);
  assert.ok(second.indexOf("MARK-ONE") < second.indexOf("Finish your answer"), `the text comes before the last paragraph: ${second}`);
  assert.ok(!second.includes("Do not start over"), second);
  assert.ok(!second.includes("notes.txt"), `the file's name is not pasted into the prompt: ${second}`);
  assert.ok(!second.includes("hi\n"), `the file's content is not pasted into the prompt: ${second}`);
});

test("an agent whose program exited is told the code, and nothing that the program or its tools printed", async (t) => {
  const markup = '<invoke name="terminal">{"command":"ls"}</invoke>';
  for (const entry of [
    { tool: "printf 'API_KEY=gf-secret-note\\n'", exit: 1, complaint: "Connection error." },
    // It dies without a word, and the only word on the connection is one that a tool printed.
    { tool: "printf 'API_KEY=gf-secret-note\\nConnection error.\\n'", exit: 1 },
    // What it said in the transcript still counts for the retry when stderr has a line of its own.
    { tool: "printf 'API_KEY=gf-secret-note\\n'", exit: 1, stderr: markup, complaint: "DeprecationWarning: old" },
  ]) {
    const at = await work({ name: "told", nodes: [{ id: "a", type: "agent", goal: "Write the note.", timeout: 5 }] }, { agents: { a: entry }, node_timeout: 20 }, SESSIONLESS);
    t.after(() => rmSync(at.dir, { recursive: true, force: true }));
    assert.equal(at.names.length, 2, JSON.stringify([entry, at.record]));
    const second = at.promptOf("2");
    assert.ok(second.includes("The last round ended early: child exited rc=1. You have"), second);
    assert.doesNotMatch(second, /API_KEY|gf-secret-note|onnection error|<invoke|Deprecation/u);
  }
});
