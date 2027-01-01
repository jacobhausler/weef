// An agent that calls weef in its terminal: the gateway runs that command, so it finds the session and none of the variables of weef. The store of
// Hermes says whose work the session does.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { agent, home } from "./home.ts";
import { CLI, life, logOf, waits } from "./support.ts";

type Row = { readonly cwd?: string; readonly source?: string; readonly before?: string; readonly ended?: string; readonly marks?: Readonly<Record<string, unknown>> | string };

test("the session of an agent at work, its sub-agents and what goes on for it after a compaction may not touch its run, and nobody else is held back", async (t) => {
  const at = home([agent("a"), agent("b"), agent("c"), { id: "q", type: "gate", question: "May it go on?", options: ["yes", "no"] }], { a: waits("never"), b: { answer: { ok: true } }, c: waits("never") });
  const run = await at.start();
  t.after(() => at.say("stop", run));
  await at.until(run, ({ a, b, c }) => a?.state === "running" && b?.state === "done" && c?.state === "running");
  const calls = logOf(at.script);
  const sessionOf = (key: string): string => calls.find((one) => one.key === key)?.session ?? assert.fail(JSON.stringify(calls));
  const [a, b, c] = [sessionOf("a#0"), sessionOf("b#0"), sessionOf("c#0")];
  const [inA, inB, inC] = ["a", "b", "c"].map((step) => ({ cwd: join(String(at.env["WEEF_HOME"]), "runs", run, "run", "work", step) })) as [Row, Row, Row];
  // A session of c that became too long.
  const long = { ...inC, ended: "compression" };
  const agents: Readonly<Record<string, Row>> = {
    [a]: { ...inA, marks: "{" }, [c]: { ...long, marks: "" },
    sub: { before: a, source: "subagent", marks: { _delegate_from: a } },
    "sub of sub": { ...inA, before: "sub", source: "subagent", marks: { _delegate_from: "sub" } },
    "sub that a chat's label was put on": { cwd: at.dir, before: a, source: "telegram", marks: { _delegate_from: a } },
    "long sub": { before: a, source: "subagent", ended: "compression", marks: { _delegate_from: a } },
    "rest of the long sub": { before: "long sub", source: "subagent", marks: { _delegate_from: a } },
    rest: { ...inC, before: c }, "sub of the rest": { before: "rest", source: "subagent", marks: { _delegate_from: "rest" } },
  };
  const others: Readonly<Record<string, Row>> = {
    "of an agent that is through": { ...inB, before: b, source: "subagent", marks: { _delegate_from: b } }, [b]: inB,
    chat: { ...inA, source: "cli" }, "begun from a": { ...inA, before: a }, "sub of somebody else": { ...inA, before: a, source: "subagent", marks: { _delegate_from: "chat" } }, "branch of a": { ...inA, before: a, marks: { _branched_from: a } },
    "branch of c": { ...inC, before: c, marks: { _branched_from: c } }, "after /new in c": { ...inC, before: c, marks: { _reset_from: c } },
    "by a tool of c": { ...inC, before: c, source: "tool" }, "sub that is a chat now": { ...inA, before: a, source: "subagent", marks: { _delegate_from: a, _chat_adopted: true } },
    "sub of c that is a chat now": { ...inC, before: c, source: "subagent", marks: { _delegate_from: c, _chat_adopted: true } },
    "nowhere": {}, "elsewhere": { cwd: at.dir, before: "nowhere", source: "subagent", marks: { _delegate_from: "nowhere" } },
    "in a folder that is gone": { cwd: join(at.dir, "gone", "run", "work", "a") },
    // Two that name each other are no endless search.
    one: { cwd: at.dir, before: "two", marks: { _delegate_from: "two" } }, two: { cwd: at.dir, before: "one", marks: { _delegate_from: "one" } },
  };
  const db = new DatabaseSync(join(at.dir, "state.db"));
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, source TEXT NOT NULL, parent_session_id TEXT, end_reason TEXT, model_config TEXT)");
  for (const [id, { cwd, source = "oneshot", before, ended, marks }] of Object.entries({ ...agents, ...others })) {
    db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)").run(id, cwd ?? null, source, before ?? null, ended ?? null, marks === undefined ? null : typeof marks === "string" ? marks : JSON.stringify(marks));
  }
  db.close();
  const asks = async (session: string, ...args: readonly string[]) => {
    const { stdout } = await life([CLI, ...args], { ...at.env, HERMES_SESSION_ID: session });
    return JSON.parse(stdout) as { readonly run?: string; readonly refused?: { readonly errorType?: string } | string };
  };
  const plain = at.file("plain.json", { name: "plain", nodes: [{ id: "e", type: "echo", output: 1 }] });
  for (const id of [...Object.keys(agents), ...Object.keys(others), "one that is in no store"]) {
    const isAgent = id in agents;
    const { refused } = await asks(id, "release", run, "nothing", "yes");
    if (isAgent) assert.equal(typeof refused === "object" ? refused.errorType : refused, "own_run", id);
    else assert.equal(refused, "not_found", id);
    const { about } = await at.status(String((await asks(id, "run", plain)).run));
    assert.deepEqual([about.depth, about.parent], isAgent ? [2, run] : [1, undefined], id);
  }
  assert.deepEqual([(await asks(a, "release", run, "q", "yes")).refused, (await asks("sub", "stop", run)).refused].map((no) => typeof no === "object" ? no.errorType : no), ["own_run", "own_run"]);
  await at.until(run, ({ a: still, q }) => still?.state === "running" && q?.state === "asking");
  assert.equal((await asks("chat", "release", run, "q", "yes")).refused, undefined);
  await at.until(run, ({ q }) => q?.state === "done");
  // Somebody ends an agent and goes on in its session.
  assert.equal((await asks("chat", "kill", run, "a")).refused, undefined);
  await at.until(run, ({ a: ended }) => ended?.state !== "running");
  assert.equal((await asks(a, "release", run, "nothing", "yes")).refused, "not_found");
  assert.equal((await asks(a, "stop", run)).refused, undefined);
});
