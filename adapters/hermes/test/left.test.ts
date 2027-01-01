// What a round of Hermes left in the background: ended when weef stops or cuts it, kept when it ends by itself, and never
// asked of the gateway for an ordinary step. `endLeft` resumes a session before it asks for its processes.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import hermes from "../src/index.ts";
import { agent, home, verdict } from "./home.ts";
import { logOf, lives, waits } from "./support.ts";
import { standinGateway } from "./standin/gateway.ts";

const OTHER = "local-other-session";

/** The session that the stand-in logged for a key. */
async function sessionOf(script: string, key: string): Promise<string> {
  for (let tries = 0; tries < 400; tries += 1) {
    const session = logOf(script).find((call) => call.key === key)?.session;
    if (session !== undefined) return session;
    await sleep(25);
  }
  assert.fail(`no session was logged for ${key}`);
  return "";
}

const lines = (file: string): number => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line !== "").length : 0;
const writer = (file: string): string => `while :; do echo x >> ${JSON.stringify(file)}; sleep 0.05; done`;

async function grows(file: string): Promise<number> {
  for (let tries = 0; tries < 200; tries += 1) {
    const count = lines(file);
    if (count > 0) return count;
    await sleep(25);
  }
  assert.fail(`no writer wrote ${file}`);
  return 0;
}

async function gone(pid: number): Promise<void> {
  for (let tries = 0; tries < 600; tries += 1) {
    if (!lives(pid)) return;
    await sleep(25);
  }
  assert.fail(`process ${String(pid)} still lives`);
}

type Notes = { readonly atWork?: readonly { readonly step: string; readonly why: string }[] };

function withGateway(t: TestContext, nodes: readonly object[], agents: Readonly<Record<string, unknown>>, root: object = {}) {
  const at = home(nodes, agents, root);
  const gateway = standinGateway(at.script, String(at.env["HERMES_HOME"]));
  t.after(() => { gateway.down(); });
  return { ...at, gateway };
}

/** Points the adapter at this home's stand-in `hermes` and gateway script while the test runs. */
function talkedTo(t: TestContext, at: ReturnType<typeof withGateway>) {
  const old = { bin: process.env["WEEF_HERMES_BIN"], standin: process.env["WEEF_STANDIN"] };
  process.env["WEEF_HERMES_BIN"] = String(at.env["WEEF_HERMES_BIN"]);
  process.env["WEEF_STANDIN"] = String(at.env["WEEF_STANDIN"]);
  t.after(() => {
    if (old.bin === undefined) delete process.env["WEEF_HERMES_BIN"]; else process.env["WEEF_HERMES_BIN"] = old.bin;
    if (old.standin === undefined) delete process.env["WEEF_STANDIN"]; else process.env["WEEF_STANDIN"] = old.standin;
  });
}

/** A profile home with a config, as Hermes needs to start an agent in one. */
function profileHome(dir: string): void {
  const at = join(dir, "profiles", "work");
  mkdirSync(at, { recursive: true });
  writeFileSync(join(at, "config.yaml"), "");
  writeFileSync(join(at, "workflow_team.json"), JSON.stringify({ accept_from: ["default"] }));
}

/** A run at work, its first session, and real background writers of it and of another session of the same server. */
async function twoSessions(at: ReturnType<typeof withGateway>, run: string, dir: string) {
  await at.gateway.up();
  await at.until(run, ({ a }) => a?.state === "running");
  const session = await sessionOf(at.script, "a#0");
  const mine = join(dir, "mine.log");
  const other = join(dir, "other.log");
  const one = at.gateway.background(session, writer(mine));
  const two = at.gateway.background(OTHER, writer(other));
  await Promise.all([grows(mine), grows(other)]);
  return { session, mine, other, one, two, cleanup: () => { for (const pid of [one.pid, two.pid]) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } } } };
}

test("endLeft resumes a session, ends what it left over one connection, and leaves another session's command", async (t) => {
  const at = withGateway(t, [agent("a"), agent("b")], { a: waits("a"), b: { answer: { ok: true } } });
  talkedTo(t, at);
  const run = await at.start();
  const { session, one, two, cleanup } = await twoSessions(at, run, at.dir);
  t.after(cleanup);
  const other = await sessionOf(at.script, "b#0");
  const talk = hermes.talk;
  assert.ok(talk?.endLeft !== undefined);
  const before = at.gateway.connections();
  const answers = await talk.endLeft([{ id: session, home: at.dir }, { id: other, home: at.dir }], () => true);
  assert.equal(at.gateway.connections(), before + 1, "more than one connection for the sessions of one home");
  assert.deepEqual(answers, [{ session }, { session: other }]);
  assert.ok(at.gateway.calls.indexOf("session.resume") >= 0 && at.gateway.calls.indexOf("session.resume") < at.gateway.calls.indexOf("process.list"), at.gateway.calls.join(","));
  await gone(one.pid);
  assert.ok(lives(two.pid), "another session's command was ended too");
  assert.ok(!at.gateway.calls.includes("process.stop"));
  await at.say("stop", run);
  assert.equal(verdict(await at.status(run, "wait")), "stopped");
});

test("endLeft asks for the session that Hermes resumed, when a compaction went on in a new one", async (t) => {
  const at = withGateway(t, [agent("a")], {});
  talkedTo(t, at);
  await at.gateway.up();
  at.gateway.chat("local-old", false);
  at.gateway.chat("local-next", false);
  at.gateway.goesOn("local-old", "local-next");
  const { pid } = at.gateway.background("local-next", "exec sleep 301");
  t.after(() => { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } });
  assert.deepEqual(await hermes.talk?.endLeft?.([{ id: "local-old", home: at.dir }], (id) => id === "local-old"), [{ session: "local-old" }]);
  await gone(pid);
});

test("stop ends the background command of the stopped session, and another session's lives on", async (t) => {
  const at = withGateway(t, [agent("a")], { a: waits("a") });
  const run = await at.start();
  const { other, one, two, cleanup } = await twoSessions(at, run, at.dir);
  t.after(cleanup);
  const stopped = await at.say("stop", run);
  assert.equal(stopped.code, 0, stopped.no);
  assert.equal(verdict(await at.status(run, "wait")), "stopped");
  await gone(one.pid);
  assert.ok(lives(two.pid), "the other session's command was ended too");
  const before = lines(other);
  await sleep(200);
  assert.ok(lines(other) > before, "the other session's command stopped writing");
  assert.ok(!at.gateway.calls.includes("process.stop"), "the adapter never calls process.stop");
  assert.ok(at.gateway.calls.includes("process.list") && at.gateway.calls.includes("process.kill"), at.gateway.calls.join(","));
  assert.equal((stopped.out as Notes).atWork, undefined, JSON.stringify(stopped.out));
});

test("a time limit ends the agent and its background command", async (t) => {
  const at = withGateway(t, [agent("a", { timeout: 2 })], { a: waits("never", { answer: { ok: true } }) });
  const run = await at.start();
  const { other, one, two, cleanup } = await twoSessions(at, run, at.dir);
  t.after(cleanup);
  await at.status(run, "wait");
  await gone(one.pid);
  assert.ok(lives(two.pid));
  const before = lines(other);
  await sleep(200);
  assert.ok(lines(other) > before);
});

test("a step that ends by itself keeps what it left, and nobody asks the gateway", async (t) => {
  const at = withGateway(t, [agent("a")], { a: waits("a") }, { name: "left" });
  const run = await at.start();
  await at.gateway.up();
  await at.until(run, ({ a }) => a?.state === "running");
  const session = await sessionOf(at.script, "a#0");
  const file = join(at.dir, "kept.log");
  const bg = at.gateway.background(session, writer(file));
  t.after(() => { try { process.kill(-bg.pid, "SIGKILL"); } catch { /* gone */ } });
  await grows(file);
  at.letGo("a");
  assert.equal(verdict(await at.status(run, "wait")), "done");
  assert.ok(lives(bg.pid), "the command did not live on");
  assert.ok(!at.gateway.calls.includes("process.list") && !at.gateway.calls.includes("process.kill"), at.gateway.calls.join(","));
  assert.equal(((await at.say("status", run)).out as Notes).atWork, undefined);
});

test("a gateway that is away or refuses still lets stop end the run, and says what could not be ended", async (t) => {
  for (const mode of ["away", "refuse"] as const) {
    const at = withGateway(t, [agent("a")], { a: waits("a") });
    await at.gateway.up();
    if (mode === "away") at.gateway.down(); else at.gateway.refuse("process.list", "denied");
    const run = await at.start();
    await at.until(run, ({ a }) => a?.state === "running");
    const session = await sessionOf(at.script, "a#0");
    const file = join(at.dir, `${mode}.log`);
    const bg = at.gateway.background(session, writer(file));
    t.after(() => { try { process.kill(-bg.pid, "SIGKILL"); } catch { /* gone */ } });
    await grows(file);
    const stopped = await at.say("stop", run);
    assert.equal(stopped.code, 0, `${mode}: ${stopped.no}`);
    assert.equal(verdict(await at.status(run, "wait")), "stopped");
    const atWork = (stopped.out as Notes).atWork;
    assert.ok(Array.isArray(atWork) && atWork.length > 0, `${mode}: ${JSON.stringify(stopped.out)}`);
    assert.equal(atWork[0]?.step, "a");
    assert.match(atWork[0]?.why ?? "", /gateway|attach|absent|denied/iu);
    const status = (await at.say("status", run)).out as Notes;
    assert.ok(Array.isArray(status.atWork) && status.atWork.length > 0, `${mode}: status does not say`);
  }
});

test("endLeft leaves a session alone when mayEnd says it may not be ended", async (t) => {
  const at = withGateway(t, [agent("a")], { a: waits("a") });
  talkedTo(t, at);
  const run = await at.start();
  const { session, one, cleanup } = await twoSessions(at, run, at.dir);
  t.after(cleanup);
  const talk = hermes.talk;
  assert.ok(talk?.endLeft !== undefined);
  const before = at.gateway.calls.length;
  const answers = await talk.endLeft([{ id: session, home: at.dir }], () => false);
  assert.deepEqual(answers, [{ session }]);
  assert.ok(lives(one.pid), "endLeft killed a session that may not be ended");
  assert.ok(!at.gateway.calls.slice(before).includes("process.kill"), at.gateway.calls.join(","));
  await at.say("stop", run);
  assert.equal(verdict(await at.status(run, "wait")), "stopped");
  await gone(one.pid);
});

test("endLeft ends the sessions of the home that answers, in either order, and names only the home that is away", async (t) => {
  const at = withGateway(t, [agent("a"), agent("b", { profile: "work" })], { a: waits("a"), b: waits("b") });
  profileHome(at.dir);
  talkedTo(t, at);
  await at.gateway.up();
  const run = await at.start();
  await at.starts(2);
  const sessionA = await sessionOf(at.script, "a#0");
  const sessionB = await sessionOf(at.script, "b#0");
  const talk = hermes.talk;
  assert.ok(talk?.endLeft !== undefined);
  const here = { id: sessionA, home: at.dir };
  const away = { id: sessionB, home: at.dir, profile: "work" };
  for (const awayFirst of [true, false]) {
    const file = join(at.dir, `mine-${String(awayFirst)}.log`);
    const bg = at.gateway.background(sessionA, writer(file));
    t.after(() => { try { process.kill(-bg.pid, "SIGKILL"); } catch { /* gone */ } });
    await grows(file);
    const answers = await talk.endLeft(awayFirst ? [away, here] : [here, away], () => true);
    assert.equal(answers.length, 2, JSON.stringify(answers));
    assert.equal(answers.find((one) => one.session === sessionA)?.why, undefined, JSON.stringify(answers));
    assert.match(answers.find((one) => one.session === sessionB)?.why ?? "", /gateway|inaccessible|mismatch/iu, JSON.stringify(answers));
    await gone(bg.pid);
  }
  await at.say("stop", run);
  assert.equal(verdict(await at.status(run, "wait")), "stopped");
});

test("a stop names only the step of a profile whose gateway is away, and ends the other home's command", async (t) => {
  const at = withGateway(t, [agent("a"), agent("b", { profile: "work" })], { a: waits("a"), b: waits("b") });
  profileHome(at.dir);
  await at.gateway.up();
  const run = await at.start();
  await at.starts(2);
  const session = await sessionOf(at.script, "a#0");
  const file = join(at.dir, "mine.log");
  const bg = at.gateway.background(session, writer(file));
  t.after(() => { try { process.kill(-bg.pid, "SIGKILL"); } catch { /* gone */ } });
  await grows(file);
  const stopped = await at.say("stop", run);
  assert.equal(stopped.code, 0, stopped.no);
  assert.equal(verdict(await at.status(run, "wait")), "stopped");
  await gone(bg.pid);
  const atWork = (stopped.out as Notes).atWork;
  assert.ok(Array.isArray(atWork), JSON.stringify(stopped.out));
  assert.deepEqual(atWork.map((one) => one.step), ["b"], JSON.stringify(atWork));
  assert.match(atWork[0]?.why ?? "", /gateway|inaccessible|mismatch/iu);
  const detail = (await at.say("status", run, "--detail")).out as Notes;
  assert.ok(Array.isArray(detail.atWork) && detail.atWork.some((one) => one.step === "b" && one.why !== ""), JSON.stringify(detail.atWork));
});

test("a gateway that hangs after ending one session names only the other, also when attach took two seconds", async (t) => {
  const at = withGateway(t, [agent("a"), agent("b")], { a: waits("a"), b: waits("b") });
  await at.gateway.up();
  const slow = join(at.dir, "slow-hermes");
  writeFileSync(slow, `#!/bin/sh\n[ "$1" = gateway ] && sleep 2\nexec '${String(at.env["WEEF_HERMES_BIN"])}' "$@"\n`);
  chmodSync(slow, 0o755);
  (at.env as unknown as Record<string, string>)["WEEF_HERMES_BIN"] = slow;
  const run = await at.start();
  await at.starts(2);
  const sessionOf = (key: string): string => logOf(at.script).find((call) => call.key === key)?.session ?? "";
  const one = at.gateway.background(sessionOf("a#0"), "exec sleep 300");
  const two = at.gateway.background(sessionOf("b#0"), "exec sleep 301");
  t.after(() => { for (const pid of [one.pid, two.pid]) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } } });
  at.gateway.after = (method) => { if (method === "process.kill") at.gateway.slow = true; };
  const began = Date.now();
  const stopped = await at.say("stop", run);
  at.gateway.slow = false;
  assert.equal(stopped.code, 0, stopped.no);
  assert.ok(Date.now() - began < 15_000, `stop waited ${String(Date.now() - began)} ms`);
  const atWork = (stopped.out as Notes).atWork;
  assert.deepEqual(atWork?.map((item) => item.step), ["b"], JSON.stringify(stopped.out));
  assert.match(atWork?.[0]?.why ?? "", /did not answer in 9 s/u);
  await gone(one.pid);
});
