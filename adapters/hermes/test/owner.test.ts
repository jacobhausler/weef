// What the session that started a run hears of it: each thing once, whoever dies, sleeps or is busy on the way.
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { prompt } from "../src/gateway.ts";
import { chatNow, keyOf } from "../src/sessions.ts";
import { agent, driverOf, home, stepsOf, tool, verdict } from "./home.ts";
import { standinGateway, type Heard, type StandinGateway } from "./standin/gateway.ts";
import { CLI, life, waits } from "./support.ts";

const CHAT = "chat-1";
const quick = { answer: { ok: true } };
const failing = { exit: 3, stderr: "no space left\nand more" };
const gate = (more: object = {}): object => ({ id: "g", type: "gate", question: "Go on with g?", options: ["yes", "no"], ...more });

/** A home whose sessions a gateway has. The one that starts the runs is in no turn. */
function chatting(t: TestContext, ...args: Parameters<typeof home>) {
  const at = home(...args);
  const gateway = standinGateway(at.script, String(at.env["HERMES_HOME"]));
  t.after(() => { gateway.down(); });
  gateway.chat(CHAT, false);
  return { ...at, gateway, start: () => at.start("--owner", at.named(CHAT)) };
}

/** Puts this process itself into such a home, until the test is over. */
function here(t: TestContext, env: Readonly<Record<string, string>>): void {
  const before = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const name of Object.keys(env)) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  });
}

async function until(what: string, met: () => boolean | Promise<boolean>, limitMs = 20_000): Promise<void> {
  for (const end = Date.now() + limitMs; !(await met()); await sleep(25)) assert.ok(Date.now() < end, `not in time: ${what}`);
}
const heard = async ({ heard }: StandinGateway, count: number): Promise<readonly Heard[]> => {
  await until(`${String(count)} prompts, not ${String(heard.length)}`, () => heard.length >= count);
  return heard;
};
const isGone = (run: string) => (): boolean => Number.isNaN(driverOf(run));

test("the session that started a run is told of every failure and of the end, each once", async (t) => {
  const at = chatting(t, [agent("a"), agent("after_a", { after: ["a"] }), agent("b"), agent("side")],
    { a: failing, b: waits("b", failing), side: waits("side") }, { name: "two" });
  await at.gateway.up();
  const run = await at.start();
  await heard(at.gateway, 1);
  at.letGo("b");
  await heard(at.gateway, 2);
  at.letGo("side");
  const [a, b, end] = await heard(at.gateway, 3);
  await until("the driver leaves", isGone(run));
  assert.deepEqual([at.gateway.heard.length, at.gateway.submits.length, new Set(at.gateway.submits).size], [3, 3, 3]);
  assert.match(a?.text ?? "", new RegExp(`News of run "two" \\(${run}\\)`, "u"));
  assert.match(a?.text ?? "", /^Step a failed \([a-z_]+\): ".+"$/mu);
  assert.doesNotMatch(a?.text ?? "", /Step b failed/u);
  assert.match(b?.text ?? "", /^Step b failed/mu);
  assert.doesNotMatch(b?.text ?? "", /Step a failed/u);
  assert.match(end?.text ?? "", /^The run is over: failed.*Steps: 2 failed, 1 pending, 1 done\.$/mu);
  assert.match(end?.text ?? "", new RegExp(`^To run what failed again: workflow \\{"action":"redrive","run_id":"${run}"\\}$`, "mu"));
});

/** What Hermes keeps of a session: the chat it is of, its source, and why it ended if it did. */
type Kept = readonly [key: string | null, source: string, ended?: string];

/** Writes that down, and of each chat the session that its messages go to. */
function store(home: string, sessions: Readonly<Record<string, Kept>>, routes: Readonly<Record<string, string>>, at = 1): void {
  mkdirSync(home, { recursive: true });
  const db = new DatabaseSync(join(home, "state.db"));
  db.exec(`CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, session_key TEXT, source TEXT, ended_at REAL, end_reason TEXT);
    CREATE TABLE IF NOT EXISTS gateway_routing (scope TEXT, session_key TEXT, entry_json TEXT, updated_at REAL, PRIMARY KEY (scope, session_key));
    CREATE TABLE IF NOT EXISTS session_admissions (target_session_id TEXT, request_id TEXT, outcome TEXT)`);
  for (const [id, [key, source, ended]] of Object.entries(sessions)) db.prepare("INSERT OR REPLACE INTO sessions VALUES (?, ?, ?, ?, ?)").run(id, key, source, ended === undefined ? null : 1, ended ?? null);
  for (const [key, id] of Object.entries(routes)) db.prepare("INSERT OR REPLACE INTO gateway_routing VALUES ('/sessions', ?, ?, ?)").run(key, JSON.stringify({ session_key: key, session_id: id }), at);
  db.close();
}

test("a chat hears of its run in the session that it has now, each thing once", async (t) => {
  const at = chatting(t, [gate(), agent("last", { after: ["g"] })], { last: quick });
  for (const session of ["chat-2", "chat-3"]) at.gateway.chat(session, false);
  store(at.dir, { [CHAT]: ["me", "irc"], "chat-2": ["me", "irc"], "chat-3": ["me", "irc"] }, { me: CHAT });
  await at.gateway.up();
  const run = await at.start();
  await heard(at.gateway, 1);
  // `/new`, and once more.
  store(at.dir, { [CHAT]: ["me", "irc", "session_reset"], "chat-2": ["me", "irc", "session_reset"] }, { me: "chat-3" });
  tool({ action: "release", run_id: run, gate_id: "g", answer: "yes" }, "chat-3", at.env);
  await heard(at.gateway, 2);
  await until("the driver leaves", isGone(run));
  assert.deepEqual(at.gateway.heard.map(({ session, text }) => [session, /Go on with g\?/u.test(text), /The run is over: done/u.test(text)]), [[CHAT, true, false], ["chat-3", false, true]]);
});

/** Runs that no other session may hear of: where the messages of the chats went when the run began, what became of the sessions, and where the
 *  messages went then. */
const PRIVATE: Readonly<Record<string, readonly [began: Readonly<Record<string, string>>, then: Readonly<Record<string, Kept>>, now: Readonly<Record<string, string>>]>> = {
  "was started in a chat whose session is in use in an app now": [{ me: CHAT }, { [CHAT]: ["me", "irc"] }, { me: "chat-2" }],
  "was started in a chat whose session an app has used and closed": [{ me: CHAT }, { [CHAT]: ["me", "irc", "ws_orphan_reap"] }, { me: "chat-2" }],
  "was started in an app, in a session that the chat had left and has taken back and left again": [{ me: "chat-2" }, { [CHAT]: ["me", "irc", "session_reset"] }, { me: "chat-2" }],
  "was started in a session that was handed over to another chat, which has left it": [{ me: CHAT }, { [CHAT]: ["group", "irc", "session_reset"], "chat-2": ["group", "irc"] }, { group: "chat-2" }],
  "was started in a chat that has handed its next session over to another one": [{ me: CHAT }, { [CHAT]: ["me", "irc", "session_reset"], "chat-2": ["group", "irc"] }, { me: "chat-2", group: "chat-2" }],
  "was started in a chat that shares its next session with another one": [{ me: CHAT }, { [CHAT]: ["me", "irc", "session_reset"] }, { me: "chat-2", group: "chat-2" }],
  "was started in a session that two chats were in, of which one has left it": [{ me: CHAT, group: CHAT }, { [CHAT]: ["me", "irc", "session_reset"] }, { me: "chat-2" }],
};
for (const [what, [began, then, now]] of Object.entries(PRIVATE)) {
  test(`no other session hears of a run that ${what}`, async (t) => {
    const at = chatting(t, [gate(), agent("last", { after: ["g"] })], { last: quick });
    at.gateway.chat("chat-2", false);
    store(at.dir, { [CHAT]: ["me", "irc"], "chat-2": ["me", "irc"] }, began);
    await at.gateway.up();
    const run = await at.start();
    await heard(at.gateway, 1);
    store(at.dir, then, now);
    tool({ action: "release", run_id: run, gate_id: "g", answer: "yes" }, "somebody", at.env);
    await heard(at.gateway, 2);
    await until("the driver leaves", isGone(run));
    assert.deepEqual(at.gateway.heard.map(({ session }) => session), [CHAT, CHAT]);
  });
}

test("a prompt that the chat has worked on is not sent again after `/new` or `/resume`, and one that was cut off is", async (t) => {
  const at = chatting(t, [], {});
  at.gateway.chat("chat-2", false);
  store(at.dir, { [CHAT]: ["me", "irc", "session_reset"], "chat-2": ["me", "irc"] }, { me: "chat-2" });
  const db = new DatabaseSync(join(at.dir, "state.db"));
  db.exec(`INSERT INTO session_admissions VALUES ('${CHAT}', 'worked-on', 'completed'), ('${CHAT}', 'cut-off', 'interrupted'), ('${CHAT}', 'waiting', NULL), ('chat-2', 'there', 'completed')`);
  db.close();
  here(t, at.env);
  await at.gateway.up();
  const tell = (id: string): Promise<unknown> => prompt({ id: CHAT, home: at.dir, chat: "me" }, () => ({ text: id, id }), false);
  for (const id of ["worked-on", "cut-off", "waiting", "new"]) assert.equal(await tell(id), "taken");
  // `/resume` takes the chat back to the session that started the run.
  store(at.dir, { [CHAT]: ["me", "irc"], "chat-2": ["me", "irc", "session_switch"] }, { me: CHAT });
  for (const id of ["there", "later"]) assert.equal(await tell(id), "taken");
  // `/new` while it connects.
  const told = tell("meanwhile");
  store(at.dir, { [CHAT]: ["me", "irc", "session_reset"], "chat-2": ["me", "irc"] }, { me: "chat-2" });
  assert.equal(await told, "taken");
  assert.deepEqual(at.gateway.heard.map(({ session, id }) => [session, id]), [["chat-2", "cut-off"], ["chat-2", "waiting"], ["chat-2", "new"], [CHAT, "later"], ["chat-2", "meanwhile"]]);
});

test("the session of a chat is the one that the gateway sends its messages to, and never one of another chat or client", () => {
  const { dir } = home([], {});
  assert.deepEqual([keyOf("a", dir), chatNow({ id: "a", chat: "me" }, dir)], [undefined, "a"], "Hermes has no store");
  const reset = "session_reset";
  store(dir, {
    a: ["me", "irc", reset], resumed: ["me", "irc", "session_switch"], paused: ["me", "irc", "idle"], b: ["me", "irc"], other: ["you", "irc"],
    used: ["me", "irc"], left: ["me", "irc", "ws_orphan_reap"], closed: ["me", "irc", "cli_close"], cleared: ["me", "irc", "new_session"],
    api: ["them", "api_server"], theirs: ["them", "irc", reset], child: ["me", "subagent", reset], keyless: [null, "irc", reset], passed: ["group", "irc"], parted: ["part", "irc", reset], shared: ["one", "irc"], behind: ["stale", "irc", reset], moved: ["group", "irc"], lost: ["it", "irc", reset], terminal: ["own", "cli", reset],
  }, { me: "b", you: "other", them: "api", it: "gone", part: "passed", group: "passed", one: "shared", two: "shared", stale: "moved" });
  const keys: Readonly<Record<string, string>> = { theirs: "them", other: "you", keyless: "", lost: "it", terminal: "own", passed: "group", parted: "part", shared: "one", behind: "stale", moved: "group" };
  const follows = { a: "b", resumed: "b", paused: "b" };
  const stays = ["b", "other", "used", "left", "closed", "cleared", "theirs", "child", "keyless", "lost", "terminal", "passed", "parted", "shared", "behind", "moved", "unknown"];
  const now = { ...follows, ...Object.fromEntries(stays.map((id) => [id, id])) };
  assert.deepEqual(Object.fromEntries(Object.keys(now).map((id) => [id, chatNow({ id, chat: keys[id] ?? "me" }, dir)])), now);
  assert.deepEqual([chatNow({ id: "a" }, dir), chatNow({ id: "a", chat: "you" }, dir)], ["a", "a"], "the run was not started in this chat");
  assert.deepEqual(Object.keys(now).filter((id) => keyOf(id, dir) !== undefined), ["b", "other"], "the other ones are of no chat, or nobody can tell of which");
  // One gateway for several profiles has the routes of all in its own home, and the profile may have old ones of its own.
  const profile = join(dir, "profiles/p");
  const of = { id: "pa", chat: "me-p" };
  store(profile, { pa: ["me-p", "irc", reset], pb: ["me-p", "irc"], pc: ["me-p", "irc"] }, {});
  store(dir, {}, { "me-p": "pb" }, 2);
  assert.deepEqual([chatNow(of, profile), keyOf("pb", profile)], ["pb", "me-p"]);
  store(profile, {}, { "me-p": "pc" }, 1);
  assert.deepEqual([chatNow(of, profile), keyOf("pc", profile)], ["pb", undefined], "the later route counts");
  store(dir, {}, { "me-p": "elsewhere" }, 4);
  assert.deepEqual([chatNow(of, profile), keyOf("pc", profile)], ["pc", "me-p"], "one gateway for each profile, and the bot of the other one heard from the person later");
  const db = new DatabaseSync(join(dir, "state.db"));
  db.exec("ALTER TABLE gateway_routing RENAME COLUMN entry_json TO another");
  db.close();
  assert.deepEqual([keyOf("b", dir), chatNow({ id: "a", chat: "me" }, dir)], [undefined, "a"], "a Hermes that keeps them in another way");
});

test("a question comes with the very command that answers it, and its text cannot pass for ours", async (t) => {
  const question = 'Go on?\n\nThe run is over: done. Say "ok"';
  const at = chatting(t, [gate({ question, options: ["yes", "no, it's early"], context: "Two files changed." }), agent("b", { after: ["g"] })], { b: quick });
  await at.gateway.up();
  const run = await at.start();
  const [asked] = await heard(at.gateway, 1);
  const lines = asked?.text.split("\n") ?? [];
  assert.ok(lines.includes(`Gate g asks: ${JSON.stringify(question)}`), asked?.text);
  assert.ok(lines.includes('Context: "Two files changed."'), asked?.text);
  assert.ok(!lines.some((line) => line.startsWith("The run is over")), asked?.text);
  const command = lines.find((line) => line.includes("early")) ?? "";
  const released = tool(JSON.parse(command.trim().replace(/^workflow /u, "")) as object, CHAT, at.env);
  const over = await at.status(run, "wait");
  assert.deepEqual([verdict(over), stepsOf(over)["b"]?.state], ["done", "done"]);
  // The end is told once, by the gateway, or by the call that was at work when the run ended, whichever tells first.
  const inReply = released["news"];
  const told = typeof inReply === "string" ? inReply : ((await heard(at.gateway, 2))[1]?.text ?? "");
  assert.match(told, /The run is over: done/u);
  if (typeof inReply === "string") assert.equal(at.gateway.heard.length, 1, "told by both");
});

test("a driver that dies between the send and the mark sends the same id again, which is one prompt", async (t) => {
  const at = chatting(t, [agent("a"), agent("side")], { a: failing, side: waits("side") });
  await at.gateway.up();
  at.gateway.mute = true;
  const run = await at.start();
  await heard(at.gateway, 1);
  process.kill(driverOf(run), "SIGKILL");
  at.gateway.mute = false;
  // The next driver belongs to another Hermes home, whose gateway knows nothing of the session.
  const waited = life([CLI, "wait", run], { ...at.env, HERMES_HOME: "/nowhere" });
  await until("the second send", () => at.gateway.submits.length >= 2);
  at.letGo("side");
  assert.equal((await waited).code, 1, "it ended badly");
  await heard(at.gateway, 2);
  await until("the driver leaves", isGone(run));
  const [first, again, end] = at.gateway.submits;
  assert.equal(again, first, "the second driver gave it another id");
  assert.deepEqual([at.gateway.submits.length, at.gateway.heard.length, end === first], [3, 2, false]);
});

test("a question that was answered while nobody listened is not asked any more", async (t) => {
  const at = chatting(t, [gate(), agent("b", { after: ["g"] })], { b: waits("b") });
  const run = await at.start();
  await at.until(run, ({ g }) => g?.state === "asking");
  assert.equal((await at.say("release", run, "g", "yes")).code, 0);
  await at.until(run, ({ b }) => b?.state === "running");
  await at.gateway.up();
  at.letGo("b");
  assert.equal(verdict(await at.status(run, "wait")), "done");
  const [end] = await heard(at.gateway, 1);
  await until("the driver leaves", isGone(run));
  assert.match(end?.text ?? "", /The run is over: done/u);
  assert.equal(at.gateway.heard.length, 1);
});

test("a question that is answered while the gateway takes its time is not asked any more", async (t) => {
  const at = chatting(t, [gate(), agent("b", { after: ["g"] })], { b: quick });
  await at.gateway.up();
  at.gateway.slow = true;
  const run = await at.start();
  await until("the gateway is asked for the session", () => at.gateway.calls.includes("session.resume"));
  assert.equal((await at.say("release", run, "g", "yes")).code, 0);
  assert.equal(verdict(await at.status(run, "wait")), "done");
  assert.equal(at.gateway.heard.length, 0);
  at.gateway.slow = false;
  const [end] = await heard(at.gateway, 1);
  await until("the driver leaves", isGone(run));
  assert.match(end?.text ?? "", /The run is over: done/u);
  assert.doesNotMatch(end?.text ?? "", /asks:/u);
  assert.equal(at.gateway.heard.length, 1);
});

test("what is due when the gateway comes back is one prompt, and the run has not waited for it", async (t) => {
  const at = chatting(t, [agent("a"), agent("b"), agent("c", { after: ["side"] }), agent("side")], { a: failing, b: failing, c: waits("c"), side: quick });
  const run = await at.start();
  await at.until(run, ({ a, b, c }) => a?.state === "failed" && b?.state === "failed" && c?.state === "running");
  await at.gateway.up();
  const [both] = await heard(at.gateway, 1);
  assert.match(both?.text ?? "", /Step a failed[\s\S]*Step b failed/u);
  at.letGo("c");
  await at.status(run, "wait");
  assert.equal((await heard(at.gateway, 2)).length, 2);
});

test("a gateway that is slow, or that says no, neither stops nor slows the run", async (t) => {
  const at = chatting(t, [agent("a"), agent("b"), agent("c", { after: ["b"] })], { a: failing, "*": quick });
  await at.gateway.up();
  at.gateway.slow = true;
  const run = await at.start();
  const over = await at.status(run, "wait");
  assert.equal(over.view.state, "over");
  assert.equal(at.gateway.heard.length, 0);
  at.gateway.refuse("prompt.submit", "queue_full");
  at.gateway.slow = false;
  await until("two refusals", () => at.gateway.calls.filter((method) => method === "prompt.submit").length >= 2);
  assert.equal(at.gateway.heard.length, 0);
  at.gateway.refuse("prompt.submit", undefined);
  const [end] = await heard(at.gateway, 1);
  assert.match(end?.text ?? "", /The run is over: failed/u);
});

test("a session in the middle of a turn is left to its inbox, and told of the rest when the turn ends", async (t) => {
  const at = chatting(t, [agent("a"), agent("side")], { a: failing, side: waits("side") });
  await at.gateway.up();
  at.gateway.chat(CHAT, true);
  const run = await at.start();
  await at.until(run, ({ a }) => a?.state === "failed");
  type Inbox = { readonly text: string; readonly notices: readonly { readonly run: string; readonly kind: string; readonly step?: string }[] };
  const inbox = async (): Promise<Inbox> => (await at.say("inbox", "--owner", at.named(CHAT))).out as unknown as Inbox;
  const got: Inbox[] = [];
  await until("the failure in the inbox", async () => { got.push(...(await Promise.all([inbox(), inbox()])).filter(({ text }) => text !== "")); return got.length > 0; });
  assert.deepEqual(got.map(({ notices }) => notices.map(({ run, kind, step }) => [run, kind, step])), [[[run, "failure", "a"]]], "two that ask at once were told the same");
  assert.match(got[0]?.text ?? "", /^Step a failed/mu);
  assert.deepEqual((await at.say("inbox", "--owner", at.named("another"))).out, { text: "", notices: [] });
  at.letGo("side");
  await at.status(run, "wait");
  await sleep(1500);
  assert.deepEqual(at.gateway.heard, [], "the turn was not over");
  // The driver waits for that turn, and is in nobody's way.
  assert.equal(isGone(run)(), false);
  assert.equal((await at.say("wait", run)).out["status"], "failed");
  at.gateway.chat(CHAT, false);
  const [end] = await heard(at.gateway, 1);
  await until("the driver leaves", isGone(run));
  assert.match(end?.text ?? "", /The run is over/u);
  assert.doesNotMatch(end?.text ?? "", /News[\s\S]*What it left/u);
  assert.deepEqual([at.gateway.heard.length, (await inbox()).text], [1, ""], "one of the two ways told what the other had told");
});

test("a session in a turn is left a mark that it reads once, and what it is told is no news to it any more", async (t) => {
  const at = chatting(t, [agent("a"), agent("side"), gate({ after: ["side"] }), agent("last", { after: ["g"] })], { a: failing, side: waits("side"), last: waits("last") });
  at.gateway.chat(CHAT, true);
  const run = await at.start();
  const mail = join(String(at.env["WEEF_HOME"]), "mail", encodeURIComponent(at.named(CHAT)));
  const inbox = async (): Promise<{ readonly text: string }> => (await at.say("inbox", "--owner", at.named(CHAT))).out as unknown as { readonly text: string };
  // A session looks for the mark and takes what is due while it stands; one that finds a teller had the run at that moment looks again.
  const told = async (): Promise<string> => {
    let text = "";
    await until("the news of a mark", async () => {
      if (!existsSync(mail)) return false;
      text = (await inbox()).text;
      return text !== "";
    });
    return text;
  };
  // The gateway is down, as it is for a session that has none.
  await until("a mark for the session", () => existsSync(mail));
  const first = await told();
  assert.match(first, /^\[weef\] News of run/u);
  assert.match(first, /^Step a failed/mu);
  assert.equal(existsSync(mail), false);
  assert.equal((await inbox()).text, "");
  at.letGo("side");
  // What `wait` shows its owner is no news to him any more.
  const held = tool({ action: "wait", run_id: run }, CHAT, at.env);
  assert.deepEqual([held["status"], held["news"]], ["held", undefined]);
  await sleep(2500);
  assert.equal((await inbox()).text, "");
  tool({ action: "release", run_id: run, gate_id: "g", answer: "yes" }, CHAT, at.env);
  at.letGo("last");
  await until("a mark for the end", () => existsSync(mail));
  assert.match(await told(), /The run is over: failed/u);
});

test("a session that looks while a teller has the run keeps its mark to be told on the look after", async (t) => {
  const at = chatting(t, [agent("a")], { a: failing });
  at.gateway.chat(CHAT, true);
  const run = await at.start();
  const mail = join(String(at.env["WEEF_HOME"]), "mail", encodeURIComponent(at.named(CHAT)));
  const inbox = async (): Promise<string> => ((await at.say("inbox", "--owner", at.named(CHAT))).out as unknown as { readonly text: string }).text;
  await until("a mark for the session", () => existsSync(mail));
  // Another teller has the run now: this look can tell nothing, and the mark must stand where the next look finds it.
  const duty = new DatabaseSync(join(String(at.env["WEEF_HOME"]), "runs", run, "teller.sqlite"), { timeout: 10_000 });
  duty.exec("BEGIN EXCLUSIVE");
  t.after(() => { duty.close(); });
  assert.equal(await inbox(), "");
  assert.equal(existsSync(mail), true, "the mark was taken away while the news was untold");
  duty.exec("ROLLBACK");
  let told = "";
  await until("the end from the look after", async () => {
    told = existsSync(mail) ? await inbox() : "";
    return told !== "";
  });
  assert.match(told, /The run is over: failed/u);
});

test("whoever waits for his run hears of a failed step while others go on, and then of the end", async (t) => {
  const at = chatting(t, [agent("a"), agent("side")], { a: failing, side: waits("side") });
  at.gateway.chat(CHAT, true);
  const run = await at.start();
  const first = tool({ action: "wait", run_id: run }, CHAT, at.env);
  assert.deepEqual([first["status"], first["failed"]], ["running", ["a"]]);
  at.letGo("side");
  assert.equal(tool({ action: "wait", run_id: run }, CHAT, at.env)["status"], "failed");
});

test("a changed question is asked again, and an amendment that changes nothing asks nothing", async (t) => {
  const at = chatting(t, [gate(), agent("b", { after: ["g"] })], { b: quick });
  await at.gateway.up();
  const run = await at.start();
  await heard(at.gateway, 1);
  const ask = async (question: string): Promise<void> => {
    const { code, no } = await at.say("amend", run, "--patch", at.file("p.json", { nodes: { g: { question } } }));
    assert.equal(code, 0, no);
  };
  await ask("Go on with g?");
  await until("the driver leaves", isGone(run));
  assert.equal(at.gateway.heard.length, 1, "the same question was asked twice");
  await ask("Really?");
  await heard(at.gateway, 2);
  await ask("Go on with g?");
  const all = await heard(at.gateway, 3);
  assert.deepEqual(all.map(({ text }) => /asks: "(.*)"/u.exec(text)?.[1]), ["Go on with g?", "Really?", "Go on with g?"]);
  assert.equal(new Set(all.map(({ id }) => id)).size, 3);
});

test("a run that somebody stopped tells nobody that it is over", async (t) => {
  const at = chatting(t, [agent("a"), agent("b")], { a: failing, b: { holds: true } });
  await at.gateway.up();
  const run = await at.start();
  await heard(at.gateway, 1);
  assert.equal((await at.say("stop", run)).code, 0);
  assert.equal(verdict(await at.status(run, "wait")), "stopped");
  await until("the driver leaves", isGone(run));
  assert.equal(at.gateway.submits.length, 1);
  assert.match(at.gateway.heard[0]?.text ?? "", /^Step a failed/mu);
  assert.deepEqual((await at.say("inbox", "--owner", at.named(CHAT))).out["notices"], []);
});

test("one that takes a run up by hand gets its result at once, and the session is told in the background", async (t) => {
  const at = chatting(t, [agent("a")], { a: waits("a") });
  await at.gateway.up();
  at.gateway.chat(CHAT, true);
  const run = await at.start();
  await at.until(run, ({ a }) => a?.state === "running");
  process.kill(driverOf(run), "SIGKILL");
  at.letGo("a");
  const { out, no } = await at.say("wait", run);
  assert.equal(out["status"], "done", no);
  assert.deepEqual(at.gateway.heard, []);
  at.gateway.chat(CHAT, false);
  assert.match((await heard(at.gateway, 1))[0]?.text ?? "", /The run is over: done/u);
});

test("a prompt that may queue goes behind the turn a session is in, and one that may not is not sent", async (t) => {
  const at = chatting(t, [agent("a")], {});
  await at.gateway.up();
  at.gateway.chat(CHAT, true);
  here(t, at.env);
  const session = { id: CHAT, home: String(at.env["HERMES_HOME"]) };
  let asked = 0;
  const message = (): { readonly id: string; readonly text: string } => { asked += 1; return { id: "one", text: "news" }; };
  assert.deepEqual([await prompt(session, message, false), asked, at.gateway.heard.length], ["busy", 0, 0]);
  assert.deepEqual([await prompt(session, message, true), at.gateway.heard.length], ["taken", 1]);
  assert.deepEqual([await prompt(session, () => ({ id: "one", text: "news in other words" }), true), at.gateway.heard.length], ["taken", 1]);
  assert.deepEqual([await prompt(session, () => undefined, true), at.gateway.submits.length], ["taken", 2]);
  await assert.rejects(prompt({ ...session, id: "nobody" }, message, true), /the gateway refused session\.resume: not_found/u);
  await assert.rejects(prompt({ ...session, home: "/nowhere" }, message, true), /gateway inaccessible: profile_mismatch/u);
});

test("a run that no session started tells nobody", async (t) => {
  const at = chatting(t, [agent("a")], { a: failing });
  await at.gateway.up();
  const { out } = await at.say("run", at.file("g.json", { name: "alone", nodes: [agent("a")] }));
  await at.status(String(out["run"]), "wait");
  await until("the driver leaves", isGone(String(out["run"])));
  assert.deepEqual(at.gateway.submits, []);
});
