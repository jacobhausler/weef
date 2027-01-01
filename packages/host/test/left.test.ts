// What a stopped or cut-off run leaves at work: a round folder carries `left` until the harness ends what its session left
// running, or holds the reason. Once a stop has been answered, no background command of the run is alive, or the reply
// and `status` name its step; whatever the order of events, and also when the adapter hangs or the driver dies.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { STORED_VERSION } from "@weefco/weef-core";
import { agent, box, driversOf, lives, until, type Said } from "./support/box.ts";

const LEFT = join(import.meta.dirname, "support/left-adapter.ts");
const EACH = join(import.meta.dirname, "support/slow-each-adapter.ts");
const NOANSWER = join(import.meta.dirname, "support/noanswer-adapter.ts");
const OTHER = "other-session";

type Row = { readonly session: string; readonly command: string; readonly process: string; readonly pid: number };
type Notes = { readonly atWork?: readonly { readonly step: string; readonly why: string }[] };

/** Small deterministic generator, so each seed is one order of events. */
function seeded(seed: number): () => number {
  let state = (seed + 0x9e37_79b9) >>> 0;
  return () => {
    state = (state + 0x6d2b_79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

const alive = (pid: number): boolean => lives(pid);
const rowsOf = (home: string): readonly Row[] => existsSync(join(home, "background.jsonl"))
  ? readFileSync(join(home, "background.jsonl"), "utf8").trim().split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Row)
  : [];

function leftBox(t: TestContext, extra: Readonly<Record<string, string>> = {}, module = LEFT) {
  const at = box({}, { harnesses: { left: { module } } });
  at.env["TALKER_HOME"] = at.home;
  Object.assign(at.env, extra);
  const pids: number[] = [];
  t.after(() => { for (const pid of pids) { try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } } } });
  return { at, pids };
}

/** One background command of a session that is not the run's, which no stop may touch. */
function otherSession(at: ReturnType<typeof leftBox>["at"], t: TestContext): Row {
  const file = join(at.home, "other.log");
  const child = spawn("/bin/sh", ["-c", `while :; do echo x >> ${JSON.stringify(file)}; sleep 0.05; done`], { detached: true, stdio: "ignore" });
  child.unref();
  const row: Row = { session: OTHER, command: "writer", process: `other-${String(child.pid ?? 0)}`, pid: child.pid ?? 0 };
  appendFileSync(join(at.home, "background.jsonl"), `${JSON.stringify({ ...row, since_ms: Date.now() })}\n`);
  t.after(() => { try { process.kill(-row.pid, "SIGKILL"); } catch { /* gone */ } });
  return row;
}

const scriptOf = (at: ReturnType<typeof leftBox>["at"], script: object): void => { writeFileSync(at.env["WEEF_STANDIN"] ?? "", JSON.stringify(script)); };
const endsOf = (home: string): readonly { readonly sessions: readonly string[] }[] => existsSync(join(home, "ends.jsonl"))
  ? readFileSync(join(home, "ends.jsonl"), "utf8").trim().split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { readonly sessions: readonly string[] })
  : [];

test("a stop ends every background command of its run, or names the step: any order, refusal or slow adapter", async (t) => {
  // Seeds 1 and 15 kill the driver under a harness that refuses and one that works; 2 has an exit handler; 3 refuses before the stop.
  const one = async (seed: number): Promise<void> => {
    const rand = seeded(seed);
    const scenario = (["refused", "plain", "exit", "killed"] as const)[Math.min(3, Math.floor(rand() * 4))] ?? "plain";
    const mode = (["normal", "refuse", "normal", "slow"] as const)[seed % 4] ?? "normal";
    const refuse = mode === "refuse" && scenario !== "refused";
    const { at, pids } = leftBox(t, scenario === "killed" || mode === "slow" ? { LEFT_MS: "800" } : {});
    const names = (notes: Notes, step: string): boolean => Array.isArray(notes.atWork) && notes.atWork.some((note) => note.step === step && note.why !== "");
    const other = otherSession(at, t);
    if (scenario === "refused") {
      writeFileSync(join(at.home, "refuse-left"), "");
      scriptOf(at, { "a#0": { waitsFor: "never", background: "exec sleep 301" }, "b#0": { waitsFor: "never", background: "exec sleep 302" } });
    } else {
      if (refuse) writeFileSync(join(at.home, "refuse-left"), "");
      scriptOf(at, {
        "a#0": { says: { ok: true }, background: "exec sleep 301" },
        "b#0": { waitsFor: "never", background: "exec sleep 302" },
        ...(scenario === "exit" ? { "post#0": { waitsFor: "post", says: { ok: true }, background: "exec sleep 303" } } : {}),
      });
    }
    const run = scenario === "refused"
      ? await at.start([agent("a", { timeout: 1, on_fail: "skip" }), agent("b", { timeout: 30 })])
      : scenario === "exit"
        ? String((await at.ok("run", at.graph([agent("a", { timeout: 30 }), agent("b", { timeout: 30 }), agent("post", { timeout: 30 })], { on_exit: "post" }))).run)
        : await at.start([agent("a", { timeout: 30 }), agent("b", { timeout: 30 })]);
    const first = await until(() => rowsOf(at.home).filter((row) => row.session !== OTHER), (all) => all.length >= 2 && all.every((row) => alive(row.pid)));
    pids.push(...first.map((row) => row.pid));
    if (scenario === "refused") {
      await until(async () => (await at.ok("status", run)) as Notes, (status) => names(status, "a"));
      rmSync(join(at.home, "refuse-left"), { force: true });
    }
    if (rand() < 0.5) await sleep(Math.floor(rand() * 200));
    let stopped: Said;
    if (scenario === "killed") {
      const stopping = at.weef("stop", run);
      await until(async () => (await at.ok("status", run)) as Notes, (status) => Array.isArray(status.atWork) && status.atWork.length > 0);
      for (const driver of driversOf(run)) { try { process.kill(driver, "SIGKILL"); } catch { /* gone */ } }
      stopped = await stopping;
    } else {
      stopped = await at.weef("stop", run);
    }
    assert.equal(stopped.code, 0, `seed ${String(seed)}: ${stopped.stderr}${JSON.stringify(stopped.out)}`);
    const reply = stopped.out as Notes;
    const status = (await at.ok("status", run)) as Notes;
    for (const row of first) {
      const step = row.command.endsWith("301") ? "a" : "b";
      if (refuse) {
        assert.ok(alive(row.pid), `seed ${String(seed)}: the refused end killed ${step}'s command`);
        assert.ok(names(reply, step) && names(status, step), `seed ${String(seed)}: reply and status must both name ${step}: ${JSON.stringify([reply.atWork, status.atWork])}`);
      } else {
        assert.equal(alive(row.pid), false, `seed ${String(seed)} ${mode}: ${step}'s command lives after stop`);
        assert.equal(names(reply, step), false, `seed ${String(seed)}: the reply lists ended ${step}: ${JSON.stringify(reply.atWork)}`);
      }
    }
    if (!refuse) assert.equal(reply.atWork, undefined, `seed ${String(seed)}: the reply lists ended work: ${JSON.stringify(reply.atWork)}`);
    if (scenario === "exit") {
      const all = await until(() => rowsOf(at.home).filter((row) => row.session !== OTHER), (rows) => rows.length >= 3);
      pids.push(...all.map((row) => row.pid));
      const post = all.find((row) => row.command.endsWith("303"));
      assert.ok(alive(post?.pid ?? 0), `seed ${String(seed)}: the exit handler's command was ended while it works`);
      writeFileSync(join(at.home, "post.go"), "");
      await at.weef("wait", run);
      await until(() => alive(post?.pid ?? 0), (is) => !is);
      assert.equal(((await at.ok("status", run)) as Notes).atWork, undefined, `seed ${String(seed)}: status after the exit handler`);
    }
    assert.ok(alive(other.pid), `seed ${String(seed)}: another session's command was ended`);
  };
  await Promise.all([1, 2, 3, 15].map(one));
});

test("a step that ends by itself keeps what it left, and asks the adapter nothing", async (t) => {
  const { at, pids } = leftBox(t);
  scriptOf(at, { "a#0": { says: { ok: true }, background: "exec sleep 300" } });
  const run = await at.start([agent("a", { timeout: 30 })]);
  const rows = await until(() => rowsOf(at.home), (all) => all.length >= 1 && alive(all[0]?.pid ?? 0));
  pids.push(rows[0]?.pid ?? 0);
  const over = await at.ok("wait", run);
  assert.equal(over.status, "done", JSON.stringify(over));
  assert.ok(alive(rows[0]?.pid ?? 0), "a done step lost its command");
  assert.equal(((await at.ok("status", run)) as Notes).atWork, undefined);
});

test("an ordinary answer with an all_results field keeps its command like any other done step", async (t) => {
  const { at, pids } = leftBox(t);
  scriptOf(at, { "a#0": { says: { all_results: [null] }, background: "exec sleep 300" } });
  const run = await at.start([agent("a", { timeout: 30 })]);
  const rows = await until(() => rowsOf(at.home), (all) => all.length >= 1 && alive(all[0]?.pid ?? 0));
  pids.push(rows[0]?.pid ?? 0);
  const over = await at.ok("wait", run);
  assert.equal(over.status, "done", JSON.stringify(over));
  assert.ok(alive(rows[0]?.pid ?? 0), "a done step lost its command");
});

test("on_fail skip hides a time limit in the record, and the command is ended all the same", async (t) => {
  const { at, pids } = leftBox(t);
  scriptOf(at, { "a#0": { waitsFor: "never", background: "exec sleep 300" } });
  const run = await at.start([agent("a", { timeout: 1, on_fail: "skip" })]);
  const rows = await until(() => rowsOf(at.home), (all) => all.length >= 1 && alive(all[0]?.pid ?? 0));
  pids.push(rows[0]?.pid ?? 0);
  await at.ok("wait", run);
  await until(() => alive(rows[0]?.pid ?? 0), (is) => !is);
  assert.equal(((await at.ok("status", run)) as Notes).atWork, undefined);
});

test("a harness that never answers delays no stop past the host limit, and the reply and status name the step", async (t) => {
  const { at, pids } = leftBox(t, { LEFT_HANG: "1" });
  scriptOf(at, { "a#0": { waitsFor: "never", background: "exec sleep 300" } });
  const run = await at.start([agent("a", { timeout: 30 })]);
  const rows = await until(() => rowsOf(at.home), (all) => all.length >= 1 && alive(all[0]?.pid ?? 0));
  pids.push(rows[0]?.pid ?? 0);
  const started = Date.now();
  const stopped = await at.weef("stop", run);
  assert.equal(stopped.code, 0, `${stopped.stderr}${JSON.stringify(stopped.out)}`);
  assert.ok(Date.now() - started < 15_000, `stop waited ${String(Date.now() - started)} ms`);
  const note = (stopped.out as Notes).atWork?.[0];
  assert.equal(note?.step, "a", JSON.stringify(stopped.out));
  assert.match(note?.why ?? "", /did not answer/u);
  const status = (await at.ok("status", run)) as Notes;
  assert.match(status.atWork?.[0]?.why ?? "", /did not answer/u);
  assert.ok(alive(rows[0]?.pid ?? 0));
});

test("a driver that dies while a reply waits for the end is followed by the next one", async (t) => {
  for (const how of ["stop", "kill"] as const) {
    const { at, pids } = leftBox(t, { LEFT_MS: "800" });
    scriptOf(at, { "a#0": { waitsFor: "never", background: "exec sleep 301" }, "post#0": { waitsFor: "post", says: { ok: true } } });
    const run = String((await at.ok("run", at.graph([agent("a", { timeout: 30 }), agent("post", { timeout: 30 })], { on_exit: "post" }))).run);
    const rows = await until(() => rowsOf(at.home), (all) => all.length >= 1 && alive(all[0]?.pid ?? 0));
    pids.push(rows[0]?.pid ?? 0);
    const asked = how === "stop" ? at.weef("stop", run) : at.weef("kill", run, "a");
    // The exit handler is asked behind the receipt, so no run that is over holds the reply.
    await until(at.calls, (calls) => calls.some(({ key }) => key === "post#0"));
    for (const driver of driversOf(run)) { try { process.kill(driver, "SIGKILL"); } catch { /* gone */ } }
    const { code, stderr, out } = await asked;
    assert.equal(code, 0, `${how}: ${stderr}${JSON.stringify(out)}`);
    assert.equal(alive(rows[0]?.pid ?? 0), false, `${how}: nobody ended the command`);
    assert.equal((out as Notes).atWork, undefined, `${how}: ${JSON.stringify(out)}`);
    writeFileSync(join(at.home, "post.go"), "");
    await at.weef("wait", run);
  }
});

test("a tick or a second stop takes up an end that was refused before", async (t) => {
  for (const how of ["tick", "stop"] as const) {
    const { at, pids } = leftBox(t);
    writeFileSync(join(at.home, "refuse-left"), "");
    scriptOf(at, { "a#0": { waitsFor: "never", background: "exec sleep 301" } });
    const run = await at.start([agent("a", { timeout: 30 })]);
    const rows = await until(() => rowsOf(at.home), (all) => all.length >= 1 && alive(all[0]?.pid ?? 0));
    pids.push(rows[0]?.pid ?? 0);
    const stopped = await at.weef("stop", run);
    assert.equal(stopped.code, 0, `${how}: ${stopped.stderr}${JSON.stringify(stopped.out)}`);
    assert.ok(Array.isArray((stopped.out as Notes).atWork), `${how}: ${JSON.stringify(stopped.out)}`);
    await until(() => driversOf(run), (drivers) => drivers.length === 0);
    rmSync(join(at.home, "refuse-left"), { force: true });
    const moved = how === "tick" ? await at.weef("tick") : await at.weef("stop", run);
    assert.equal(moved.code, how === "tick" ? 0 : 3, `${how}: ${moved.stderr}${JSON.stringify(moved.out)}`);
    await until(() => alive(rows[0]?.pid ?? 0), (is) => !is);
    await until(() => driversOf(run), (drivers) => drivers.length === 0);
    assert.equal(((await at.ok("status", run)) as Notes).atWork, undefined, how);
  }
});

test("the replies of kill and amend give the reason the end failed, and status --detail names it too", async (t) => {
  for (const how of ["kill", "amend"] as const) {
    const { at, pids } = leftBox(t, { LEFT_MS: "1000" });
    writeFileSync(join(at.home, "refuse-left"), "");
    scriptOf(at, { "a#0": { waitsFor: "never", background: "exec sleep 301" }, "b#0": { waitsFor: "never" } });
    const run = await at.start([agent("a", { timeout: 30 }), agent("b", { timeout: 30 })]);
    const rows = await until(() => rowsOf(at.home), (all) => all.length >= 1 && alive(all[0]?.pid ?? 0));
    pids.push(rows[0]?.pid ?? 0);
    const began = Date.now();
    const reply = how === "kill" ? await at.weef("kill", run, "a") : await at.weef("amend", run, "--graph", at.graph([agent("b", { timeout: 30 })]), "--accept", "*");
    assert.equal(reply.code, 0, `${how}: ${reply.stderr}${JSON.stringify(reply.out)}`);
    assert.ok(Date.now() - began < 10_000, `${how} waited ${String(Date.now() - began)} ms`);
    const notes = (reply.out as Notes).atWork;
    assert.ok(Array.isArray(notes) && notes.some((note) => note.step === "a" && note.why === "the harness refused to end it"), `${how}: ${JSON.stringify(reply.out)}`);
    const detail = (await at.ok("status", run, "--detail")) as Notes;
    assert.ok(Array.isArray(detail.atWork) && detail.atWork.some((note) => note.step === "a" && note.why !== ""), `${how} detail: ${JSON.stringify(detail.atWork)}`);
    assert.ok(alive(rows[0]?.pid ?? 0));
  }
});

test("a time limit, kill or amendment that ends an agent waiting to be asked again ends what it left", async (t) => {
  for (const how of ["limit", "limit-skip", "kill", "amend"] as const) {
    const { at, pids } = leftBox(t);
    scriptOf(at, { "a#0": { exit: 1, background: "exec sleep 301" }, "b#0": { waitsFor: "b", says: { ok: true } } });
    const more = how === "limit" || how === "limit-skip"
      ? { timeout: 2, retry: { transient: 1, bounded: 0 }, ...(how === "limit-skip" ? { on_fail: "skip" } : {}) }
      : { retry: { transient: 1, bounded: 0 } };
    const run = await at.start([agent("a", more), agent("b", { timeout: 30 })]);
    const rows = await until(() => rowsOf(at.home), (all) => all.length >= 1 && alive(all[0]?.pid ?? 0));
    pids.push(rows[0]?.pid ?? 0);
    if (how === "limit" || how === "limit-skip") {
      await until(async () => await at.ok("status", run), (status) => ["failed", "skipped"].includes(status.steps?.a?.state));
    } else {
      await until(async () => await at.ok("status", run), (status) => status.steps?.a?.retryAtMs !== undefined);
      const reply = how === "kill" ? await at.weef("kill", run, "a") : await at.weef("amend", run, "--graph", at.graph([agent("b", { timeout: 30 })]), "--accept", "*");
      assert.equal(reply.code, 0, `${how}: ${reply.stderr}${JSON.stringify(reply.out)}`);
    }
    await until(() => alive(rows[0]?.pid ?? 0), (is) => !is);
    assert.equal(((await at.ok("status", run)) as Notes).atWork, undefined, how);
  }
});

test("a pass under way leaves alone what the agent starts after it is asked again in the same session", async (t) => {
  const { at, pids } = leftBox(t, { LEFT_MS: "6000" });
  scriptOf(at, { "a#0": { calls: 1, waitsFor: "never", background: "exec sleep 301" } });
  const run = await at.start([agent("a", { timeout: 2, retry: { transient: 0, bounded: 1 } }), agent("z", { after: ["a"], timeout: 60 })]);
  const first = await until(() => rowsOf(at.home), (all) => all.length >= 1 && alive(all[0]?.pid ?? 0));
  pids.push(first[0]?.pid ?? 0);
  scriptOf(at, { "a#0": { says: { ok: true }, background: "exec sleep 302" }, "z#0": { waitsFor: "z", says: { ok: true } } });
  const rows = await until(() => rowsOf(at.home), (all) => all.length >= 2 && alive(all[1]?.pid ?? 0));
  pids.push(rows[1]?.pid ?? 0);
  writeFileSync(join(at.home, "z.go"), "");
  const over = await at.ok("wait", run);
  assert.equal(over.status, "done", JSON.stringify(over));
  assert.ok(alive(rows[1]?.pid ?? 0), "the earlier pass killed the command of the new round");
  assert.equal(((await at.ok("status", run)) as Notes).atWork, undefined);
});

test("a stop takes up an end that was refused before, and waits for it, whether a gate holds the run or its driver waits at one", async (t) => {
  for (const gate of [{ question: "go?", options: ["yes", "no"] }, { wait: { wait_s: 600 } }]) {
    const { at, pids } = leftBox(t, { LEFT_MS: "1500" });
    writeFileSync(join(at.home, "refuse-left"), "");
    scriptOf(at, { "a#0": { waitsFor: "never", background: "exec sleep 301" } });
    const run = await at.start([agent("a", { timeout: 2, on_fail: "skip" }), { id: "g", type: "gate", ...gate }]);
    const rows = await until(() => rowsOf(at.home), (all) => all.length >= 1 && alive(all[0]?.pid ?? 0));
    pids.push(rows[0]?.pid ?? 0);
    await until(async () => (await at.ok("status", run)) as Notes, (status) => status.atWork?.some(({ step, why }) => step === "a" && why !== "still being ended") === true);
    if ("question" in gate) await until(() => driversOf(run), (drivers) => drivers.length === 0);
    rmSync(join(at.home, "refuse-left"), { force: true });
    const began = Date.now();
    const stopped = await at.weef("stop", run);
    assert.equal(stopped.code, 0, `${stopped.stderr}${JSON.stringify(stopped.out)}`);
    assert.ok(Date.now() - began < 10_000, `stop waited ${String(Date.now() - began)} ms`);
    assert.equal(alive(rows[0]?.pid ?? 0), false, `${JSON.stringify(gate)}: the stop left the command that could not be ended before`);
    assert.equal((stopped.out as Notes).atWork, undefined, JSON.stringify(stopped.out));
  }
});

test("a stop while an earlier pass hangs leaves the reason in every file and no driver behind", async (t) => {
  const { at, pids } = leftBox(t, { LEFT_HANG: "1" });
  scriptOf(at, {
    "a#0": { waitsFor: "never", background: "exec sleep 301" },
    "b#0": { waitsFor: "never", background: "exec sleep 302" },
    "c#0": { says: { ok: true }, background: "exec sleep 303" },
  });
  const run = await at.start([agent("a", { timeout: 1, on_fail: "skip" }), agent("b", { timeout: 30 }), agent("c", { timeout: 30 })]);
  const rows = await until(() => rowsOf(at.home), (all) => all.length >= 3 && all.every((row) => alive(row.pid)));
  pids.push(...rows.map((row) => row.pid));
  await until(async () => await at.ok("status", run), (status) => ["failed", "skipped"].includes(status.steps?.a?.state));
  await sleep(2500);
  const stopped = await at.weef("stop", run);
  assert.equal(stopped.code, 0, `${stopped.stderr}${JSON.stringify(stopped.out)}`);
  const named = (stopped.out as Notes).atWork;
  assert.ok(Array.isArray(named) && named.length === 3 && named.every((note) => note.why !== ""), JSON.stringify(stopped.out));
  await until(() => driversOf(run), (drivers) => drivers.length === 0);
  const status = (await at.ok("status", run)) as Notes;
  assert.ok(Array.isArray(status.atWork) && status.atWork.length === 3 && status.atWork.every((note) => note.why !== "still being ended" && /did not answer/u.test(note.why)), JSON.stringify(status.atWork));
  for (const row of rows) {
    const step = row.command.endsWith("301") ? "a" : row.command.endsWith("302") ? "b" : "c";
    assert.ok(alive(row.pid), `${step}'s command was killed by a pass that hung`);
    assert.ok(status.atWork.some((note) => note.step === step), `${step} is not named`);
  }
});

test("a stop ends the commands of many agents that start theirs again, in one pass that waits for them", async (t) => {
  const n = 12;
  const { at, pids } = leftBox(t, {}, EACH);
  const seats: Record<string, object> = {};
  for (let i = 0; i < n; i += 1) seats[`f${String(i)}#0`] = { waitsFor: "never", background: `exec sleep ${String(400 + i)}`, restarts: `exec sleep ${String(500 + i)}`, restartsMs: 100 };
  scriptOf(at, seats);
  const nodes = Array.from({ length: n }, (_, i) => agent(`f${String(i)}`, { timeout: 30 }));
  const run = String((await at.ok("run", at.graph(nodes, { concurrency: n }))).run);
  const rows = await until(() => rowsOf(at.home), (all) => all.length >= n && all.every((row) => alive(row.pid)));
  pids.push(...rows.map((row) => row.pid));
  const stopped = await at.weef("stop", run);
  assert.equal(stopped.code, 0, `${stopped.stderr}${JSON.stringify(stopped.out)}`);
  assert.equal((stopped.out as Notes).atWork, undefined, JSON.stringify(stopped.out));
  const after = rowsOf(at.home);
  pids.push(...after.map((row) => row.pid));
  assert.equal(after.filter((row) => alive(row.pid)).length, 0, "a command lives after the stop");
  assert.equal(after.length, n, "a command was started again behind the pass");
  assert.deepEqual(endsOf(at.home).map((one) => one.sessions.length), [n], "more than one pass, or not every session in it");
  await sleep(300);
  assert.equal(rowsOf(at.home).filter((row) => alive(row.pid)).length, 0, "a command came up after the stop reply");
  assert.equal(((await at.ok("status", run)) as Notes).atWork, undefined);
});

test("a round cut before the harness named its session is ended in the session of the earlier round", async (t) => {
  for (const how of ["kill", "limit", "amend"] as const) {
    const { at, pids } = leftBox(t);
    scriptOf(at, { "a#0": { calls: 1, says: { wrong: true }, background: "exec sleep 301", slowStart: 60000, backgroundOnce: true }, "b#0": { waitsFor: "never" } });
    const retry = { transient: 0, bounded: 1 };
    const schema = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };
    const run = await at.start([agent("a", { retry, schema, ...(how === "limit" ? { timeout: 3 } : {}) }), agent("b", { timeout: 30 })]);
    const rows = await until(() => rowsOf(at.home), (all) => all.length >= 1 && alive(all[0]?.pid ?? 0));
    pids.push(rows[0]?.pid ?? 0);
    await until(() => at.calls().filter((one) => one.key === "a#0"), (mine) => mine.length >= 2);
    await sleep(300);
    if (how === "limit") {
      await until(async () => await at.ok("status", run), (status) => status.steps?.a?.state === "failed");
    } else {
      const reply = how === "kill" ? await at.weef("kill", run, "a") : await at.weef("amend", run, "--graph", at.graph([agent("b", { timeout: 30 })]), "--accept", "*");
      assert.equal(reply.code, 0, `${how}: ${reply.stderr}${JSON.stringify(reply.out)}`);
    }
    await until(() => alive(rows[0]?.pid ?? 0), (is) => !is);
    assert.equal(((await at.ok("status", run)) as Notes).atWork, undefined, how);
  }
});

test("a session that the adapter gives no answer for is named, not taken as ended", async (t) => {
  const { at, pids } = leftBox(t, {}, NOANSWER);
  scriptOf(at, { "a#0": { waitsFor: "never", background: "exec sleep 301" } });
  const run = await at.start([agent("a", { timeout: 30 })]);
  const rows = await until(() => rowsOf(at.home), (all) => all.length >= 1 && alive(all[0]?.pid ?? 0));
  pids.push(rows[0]?.pid ?? 0);
  const stopped = await at.weef("stop", run);
  assert.equal(stopped.code, 0, `${stopped.stderr}${JSON.stringify(stopped.out)}`);
  const note = (stopped.out as Notes).atWork?.find((one) => one.step === "a");
  assert.ok(note !== undefined && /gave no answer/u.test(note.why), JSON.stringify(stopped.out));
  assert.ok(alive(rows[0]?.pid ?? 0));
  const status = (await at.ok("status", run)) as Notes;
  assert.ok(Array.isArray(status.atWork) && status.atWork.some((one) => one.step === "a" && one.why !== "still being ended"), JSON.stringify(status));
});

test("a stopped run ends each step once, and names only the exit handler when the harness is away at its end", async (t) => {
  const { at, pids } = leftBox(t, {}, EACH);
  scriptOf(at, {
    "a#0": { says: { ok: true }, background: "exec sleep 301" },
    "b#0": { waitsFor: "never", background: "exec sleep 302" },
    "post#0": { waitsFor: "post", says: { ok: true } },
  });
  const run = String((await at.ok("run", at.graph([agent("a", { timeout: 30 }), agent("b", { timeout: 30 }), agent("post", { timeout: 30 })], { on_exit: "post" }))).run);
  const rows = await until(() => rowsOf(at.home), (all) => all.length >= 2 && all.every((row) => alive(row.pid)));
  pids.push(...rows.map((row) => row.pid));
  await until(async () => await at.ok("status", run), (status) => status.steps?.a?.state === "done");
  const stopped = await at.weef("stop", run);
  assert.equal(stopped.code, 0, `${stopped.stderr}${JSON.stringify(stopped.out)}`);
  assert.equal((stopped.out as Notes).atWork, undefined, JSON.stringify(stopped.out));
  await until(() => rows.filter((row) => alive(row.pid)).length, (count) => count === 0);
  writeFileSync(join(at.home, "refuse-left"), "");
  writeFileSync(join(at.home, "post.go"), "");
  await at.weef("wait", run);
  const status = (await at.ok("status", run)) as Notes;
  assert.deepEqual(status.atWork?.map((one) => one.step), ["post"], JSON.stringify(status));
  assert.match(status.atWork?.[0]?.why ?? "", /refused/u);
  assert.deepEqual(endsOf(at.home).map((one) => one.sessions.length), [2, 1], JSON.stringify(endsOf(at.home)));
});

test("tick leaves a run that cannot be read to its owner, even when a round carries left", async (t) => {
  const { at } = leftBox(t);
  scriptOf(at, { "a#0": { says: { ok: true } } });
  const run = await at.start([agent("a", { timeout: 30 })]);
  await at.ok("wait", run);
  const rounds = join(at.home, "runs", run, "rounds");
  for (const name of readdirSync(rounds)) writeFileSync(join(rounds, name, "left"), "");
  const db = new DatabaseSync(join(at.home, "runs", run, "run.sqlite"), { timeout: 10_000 });
  try {
    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE run SET document = ?").run(JSON.stringify({ v: STORED_VERSION }));
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  const tick = await at.weef("tick");
  assert.equal(tick.code, 0, `${tick.stderr}${JSON.stringify(tick.out)}`);
  assert.deepEqual(tick.out.started, []);
});
