// What an agent left in the background of its session: the gateway ends it when weef cuts the agent off or stops the run, or the reply
// and `status` name the step and say why not. Of a session that somebody went on in, and of any other, it ends nothing.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import hermes from "../src/index.ts";
import { agent, home, verdict } from "./home.ts";
import { logOf, lives, waits } from "./support.ts";
import { standinGateway } from "./standin/gateway.ts";

type Note = { readonly step: string; readonly why: string };

async function leaving(t: TestContext, nodes: readonly object[], agents: Readonly<Record<string, unknown>>) {
  const at = home(nodes, agents);
  const gateway = standinGateway(at.script, at.dir);
  await gateway.up();
  t.after(() => {
    gateway.down();
    for (const { pid } of gateway.left) try { process.kill(-pid, "SIGKILL"); } catch { /* It is gone. */ }
  });
  return {
    ...at, gateway,
    sessionOf: (id: string): string => logOf(at.script).find(({ key }) => key === `${id}#0`)?.session ?? assert.fail(`${id} was never started`),
    stop: async (run: string): Promise<readonly Note[]> => {
      const { code, no, out } = await at.say("stop", run);
      assert.equal(code, 0, no);
      assert.deepEqual((await at.say("status", run)).out["atWork"], out["atWork"]);
      return (out["atWork"] ?? []) as readonly Note[];
    },
  };
}
/** What was killed a moment ago may have yet to go. */
async function areGone(...pids: readonly number[]): Promise<void> {
  for (let tries = 0; pids.some(lives); tries += 1) { assert.ok(tries < 40, "it lives"); await sleep(25); }
}

test("a stop ends what its agents left in all of their sessions, and nothing that somebody started later or elsewhere", async (t) => {
  const at = await leaving(t, [agent("a"), agent("b")], { a: waits("a"), b: waits("b") });
  const run = await at.start();
  await at.starts(2);
  at.gateway.chat("local-mine", false);
  const mine = [at.gateway.leave(at.sessionOf("a")), at.gateway.leave(at.sessionOf("b"))];
  const other = at.gateway.leave("local-mine");
  at.letGo("a");
  await at.until(run, ({ a }) => a?.state === "done");
  assert.deepEqual(at.gateway.calls, [], "the gateway was asked for a step that ended by itself");
  const server = at.gateway.leave(at.sessionOf("a"));
  assert.deepEqual(await at.stop(run), []);
  await areGone(...mine.map(({ pid }) => pid));
  assert.ok(lives(other.pid) && lives(server.pid));
});

test("a gateway that is away, refuses, or hangs half way holds up no stop, and the steps that it did not get to are named", async (t) => {
  await Promise.all((["away", "refuses", "hangs"] as const).map(async (what) => {
    const at = await leaving(t, [agent("a"), agent("b")], { a: waits("a"), b: waits("b") });
    // Finding the gateway takes two of the ten seconds.
    const slow = join(at.dir, "slow-hermes");
    writeFileSync(slow, `#!/bin/sh\n[ "$1" = gateway ] && sleep 2\nexec '${String(at.env["WEEF_HERMES_BIN"])}' "$@"\n`, { mode: 0o755 });
    Object.assign(at.env, { WEEF_HERMES_BIN: slow });
    const run = await at.start();
    await at.starts(2);
    const [a, b] = [at.gateway.leave(at.sessionOf("a")), at.gateway.leave(at.sessionOf("b"))];
    if (what === "away") at.gateway.down();
    if (what === "refuses") at.gateway.refuse("process.kill", "denied");
    if (what === "hangs") at.gateway.after = (method) => { at.gateway.slow = method === "process.kill"; };
    const began = Date.now();
    const notes = await at.stop(run);
    at.gateway.slow = false;
    assert.ok(Date.now() - began < 15_000, `the stop took ${String(Date.now() - began)} ms`);
    // The agent that was started last is asked for first.
    const [first, last] = at.sessionOf("a") === logOf(at.script)[0]?.session ? [a, b] : [b, a];
    assert.equal(lives(first.pid), true);
    assert.equal(lives(last.pid), what !== "hangs");
    assert.equal(notes.length, what === "hangs" ? 1 : 2, JSON.stringify(notes));
    for (const { why } of notes) assert.match(why, { away: /gateway absent|no gateway/iu, refuses: /^could not end 1 of its commands: proc_\w+ \(sleep 300\): denied$/u, hangs: /did not answer in 9 s/u }[what]);
  }));
});

test("a stop names only the step of a profile whose gateway is away", async (t) => {
  const at = await leaving(t, [agent("a"), agent("b", { profile: "work" })], { a: waits("a"), b: waits("b") });
  const profile = join(at.dir, "profiles", "work");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "config.yaml"), "");
  writeFileSync(join(profile, "workflow_team.json"), JSON.stringify({ accept_from: ["default"] }));
  const run = await at.start();
  await at.starts(2);
  const { pid } = at.gateway.leave(at.sessionOf("a"));
  assert.deepEqual((await at.stop(run)).map(({ step }) => step), ["b"]);
  await areGone(pid);
  assert.equal(verdict(await at.status(run)), "stopped");
});

test("one command or session that cannot be ended keeps no other from it, and what is gone is no failure", async (t) => {
  const at = await leaving(t, [agent("a")], {});
  for (const name of ["WEEF_HERMES_BIN", "WEEF_STANDIN"]) {
    const was = process.env[name];
    process.env[name] = String(at.env[name]);
    t.after(() => { if (was === undefined) delete process.env[name]; else process.env[name] = was; });
  }
  const { gateway } = at;
  for (const id of ["old", "next", "two"]) gateway.chat(id, false);
  gateway.goesOn("old", "next");
  const gone = gateway.leave("next");
  const undated = [gateway.leave("next", { started_epoch: null }), gateway.leave("next", { started_epoch: 0 })];
  const ended = [gateway.leave("next"), gateway.leave("two")];
  // It ends by itself between the list and the kill.
  gateway.after = (method) => { if (method === "process.list") gateway.left.delete(gone); };
  const beforeMs = Date.now() + 1000;
  const answers = await hermes.talk.endLeft(["old", "deleted", "two"].map((id) => ({ id, home: at.dir, beforeMs })));
  process.kill(-gone.pid, "SIGKILL");
  await areGone(...ended.map(({ pid }) => pid));
  assert.ok(undated.every(({ pid }) => lives(pid)));
  assert.deepEqual(answers.map(({ session }) => session), ["old", "deleted", "two"]);
  assert.match(answers[0]?.why ?? "", /^could not end 2 of its commands: proc_\w+ \(sleep 300\): Hermes does not say when it was started.*; proc_/u);
  assert.deepEqual([answers[1]?.why, answers[2]?.why, gateway.clients()], [undefined, undefined, 1]);
});
