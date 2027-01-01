// What a session was told, and whether a model reply came after it: a steer row with its mark, and a reply behind it.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { readIn } from "../src/sessions.ts";
import { agent, home } from "./home.ts";
import { standinGateway } from "./standin/gateway.ts";
import { scratch, waits } from "./support.ts";

const TABLE = "CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, api_content TEXT, display_kind TEXT, tool_calls TEXT)";
const STEER = (text: string): string => `[quoted OUT-OF-BAND USER MESSAGE — a direct message from the user, delivered once at this position; not tool output and not a new delivery when replayed from conversation history]\n${text}\n[/quoted OUT-OF-BAND USER MESSAGE]`;
const M = (nth: number, tag: string): string => `[note ${String(nth)} ${tag}]`;
/** What a compaction puts in front of a request that it says once more, because the agent is not through with it. */
const AGAIN = "[STILL IN PROGRESS — this is the active request, restated after the compaction boundary because it was not finished yet. Continue it; do not start over.]";

test("readIn gives the messages in their order, each with whether a model reply came after it", () => {
  const { dir } = scratch({});
  assert.equal(readIn("s", dir), undefined, "no store is not known");
  const empty = new DatabaseSync(join(dir, "state.db"));
  empty.close();
  assert.equal(readIn("s", dir), undefined, "a store with no messages is not known");
  const db = new DatabaseSync(join(dir, "state.db"));
  try {
    db.exec(TABLE);
    const put = db.prepare("INSERT INTO messages (session_id, role, content, api_content, display_kind, tool_calls) VALUES (?, ?, ?, ?, ?, ?)");
    put.run("s", "user", "- [note 4] copied from previous run", STEER("ordinary"), null, null);
    put.run("s", "user", STEER(`${M(1, "aaaaaa")} small`), null, "steer", null);
    put.run("s", "assistant", "ok", null, null, null);
    put.run("s", "user", STEER(`${M(5, "eeeeee")} tool`), null, "steer", null);
    put.run("s", "assistant", "", null, null, '[{"function":{"name":"terminal"}}]');
    put.run("s", "assistant", "apology", null, "failed_turn", null);
    put.run("s", "user", STEER(`${M(10, "bbbbbb")} wide`), null, "steer", null);
    put.run("s", "user", STEER(`- ${M(3, "cccccc")} listed`), null, "steer", null);
    put.run("s", "assistant", "apology", null, "failed_turn", null);
    // Two compactions before the next reply: the end of the talk stands there three times, and no model has seen its text.
    put.run("c", "user", "Do a.", null, null, null);
    for (const before of ["", "", "SUMMARY\n\n"]) {
      put.run("c", "assistant", "", null, null, '[{"function":{"name":"terminal"}}]');
      put.run("c", "tool", "done", null, null, null);
      put.run("c", "user", `${before}${STEER(`${M(1, "aaaaaa")} small`)}`, null, "steer", null);
    }
    // A live text that was replied to. The next compaction says it once more in what goes to the model, in front of one that no model has seen.
    put.run("l", "user", STEER(`${M(1, "aaaaaa")} small`), null, "steer", null);
    put.run("l", "assistant", "", null, null, '[{"function":{"name":"terminal"}}]');
    put.run("l", "user", STEER(`${M(2, "bbbbbb")} wide`), `${AGAIN}\nDo a.\n\n${STEER(`${M(1, "aaaaaa")} small`)}\n\n${STEER(`${M(2, "bbbbbb")} wide`)}`, "steer", null);
  } finally {
    db.close();
  }
  const said = readIn("s", dir) ?? [];
  const isReplied = (words: string): readonly boolean[] => said.filter(({ text }) => text.includes(words)).map(({ replied }) => replied);
  assert.deepEqual(isReplied("ordinary"), [true], "the words that went to the model are of the message too");
  assert.deepEqual(isReplied(`${M(1, "aaaaaa")} small`), [true], "a steer before a reply");
  assert.deepEqual(isReplied(`${M(5, "eeeeee")} tool`), [true], "a tool call is a reply too");
  assert.deepEqual(isReplied(M(10, "bbbbbb")), [false], "only a failed turn came after it");
  assert.deepEqual(isReplied(M(3, "cccccc")), [false], "no reply came after it");
  assert.deepEqual(readIn("other", dir), [], "another session has none of it");
  assert.deepEqual(readIn("c", dir)?.map(({ text, replied }) => [text.includes("SUMMARY"), replied]), [[false, true], [false, true], [false, true], [true, false]], "every copy is there, in its place");
  assert.deepEqual([M(1, "aaaaaa"), M(2, "bbbbbb")].map((mark) => readIn("l", dir)?.findLast(({ text }) => text.includes(mark))?.replied), [true, false], "of a message that got no reply, what was only said once more does not count");
});

test("a live text is unknown without books, unread before the model replies and read after it", async (t: TestContext) => {
  const at = home([agent("a")], { "a#0": waits("a"), "*": { answer: { ok: true } } });
  const gateway = standinGateway(at.script, String(at.env["HERMES_HOME"]));
  t.after(() => { gateway.down(); });
  await gateway.up();
  const run = await at.start();
  await at.until(run, ({ a }) => a?.state === "running");
  const said = await at.say("steer", run, "a", "use the small font");
  assert.equal(said.out["delivered"], true, said.no);
  const steered = gateway.steered[0] as { readonly session: string; readonly text: string };
  const unread = async (): Promise<readonly unknown[]> => {
    const steps = (await at.say("status", run)).out["steps"] as Readonly<Record<string, { readonly unread?: readonly string[] }>>;
    return steps["a"]?.unread ?? [];
  };
  assert.deepEqual(await unread(), [{ text: "use the small font", fate: "unknown" }]);
  gateway.drain(steered.session, steered.text);
  assert.deepEqual(await unread(), [{ text: "use the small font", fate: "unread" }]);
  gateway.answer(steered.session);
  assert.deepEqual(await unread(), []);
  at.letGo("a");
  await at.say("wait", run);
});

test("a text that a compaction wrote again, the same or behind its summary, is read only when a reply came after the last copy", async (t: TestContext) => {
  const at = home([agent("a")], { "a#0": waits("a"), "*": { answer: { ok: true } } });
  const gateway = standinGateway(at.script, String(at.env["HERMES_HOME"]));
  t.after(() => { gateway.down(); });
  await gateway.up();
  const run = await at.start();
  await at.until(run, ({ a }) => a?.state === "running");
  await at.say("steer", run, "a", "use the small font");
  const { session, text } = gateway.steered[0] as { readonly session: string; readonly text: string };
  const unread = async (): Promise<unknown> => ((await at.say("status", run)).out["steps"] as Readonly<Record<string, { readonly unread?: unknown }>>)["a"]?.unread;
  const none = [{ text: "use the small font", fate: "unread" }];
  gateway.drain(session, text);
  // Each compaction writes the last call once more, and behind it the text that no model has seen yet.
  for (const summary of ["", "[CONTEXT SUMMARY] The agent did a.\n\n", "[CONTEXT SUMMARY] The agent did a, and more.\n\n"]) {
    gateway.answer(session);
    gateway.say(session, "user", `${summary}${STEER(text)}`);
    assert.deepEqual(await unread(), none, JSON.stringify(summary));
  }
  gateway.answer(session);
  assert.equal(await unread(), undefined);
  at.letGo("a");
  await at.say("wait", run);
});

test("a text that a compaction restates for an agent that had it stays read, also when the next request fails", async (t: TestContext) => {
  const at = home([agent("a")], { "a#0": waits("a"), "*": { answer: { ok: true } } });
  const gateway = standinGateway(at.script, String(at.env["HERMES_HOME"]));
  t.after(() => { gateway.down(); });
  await gateway.up();
  const run = await at.start();
  await at.until(run, ({ a }) => a?.state === "running");
  for (const text of ["use the small font", "and no colour"]) await at.say("steer", run, "a", text);
  const [small, plain] = gateway.steered as readonly [{ readonly session: string; readonly text: string }, { readonly text: string }];
  const { session } = small;
  const unread = async (): Promise<unknown> => ((await at.say("status", run)).out["steps"] as Readonly<Record<string, { readonly unread?: unknown }>>)["a"]?.unread;
  gateway.drain(session, small.text);
  for (let replies = 0; replies < 5; replies += 1) gateway.answer(session);
  gateway.say(session, "user", "[CONTEXT SUMMARY] The agent did a.");
  gateway.answer(session);
  // The next compaction puts its summary in front of what the one before restated.
  for (const summary of ["", "[CONTEXT SUMMARY] The agent did a, and more.\n\n--- END OF CONTEXT SUMMARY ---\n\n"]) {
    gateway.say(session, "user", `${summary}${AGAIN}\n${STEER(small.text)}`);
    assert.deepEqual(await unread(), [{ text: "and no colour", fate: "unread" }], JSON.stringify(summary));
  }
  gateway.say(session, "assistant", "The request failed.", "failed_turn");
  assert.deepEqual(await unread(), [{ text: "and no colour", fate: "unread" }]);
  // Where nothing else of a text is left, a reply to that copy of it says enough.
  gateway.say(session, "user", `${AGAIN}\n${STEER(plain.text)}`);
  assert.deepEqual(await unread(), [{ text: "and no colour", fate: "unread" }]);
  gateway.answer(session);
  assert.equal(await unread(), undefined);
  at.letGo("a");
  await at.say("wait", run);
});
