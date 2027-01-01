// What a session was told that had a model reply after it: a steer row with its mark, and a reply behind it.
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

test("readIn gives the messages that had a model reply after them", () => {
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
    put.run("s", "user", "words [note 2 dddddd] inside", null, null, null);
    // A compaction before the next reply: the end of the talk stands there twice, and no model has seen its text.
    put.run("c", "assistant", "", null, null, '[{"function":{"name":"terminal"}}]');
    put.run("c", "user", STEER(`${M(1, "aaaaaa")} small`), null, "steer", null);
    put.run("c", "assistant", "", null, null, '[{"function":{"name":"terminal"}}]');
    put.run("c", "user", STEER(`${M(1, "aaaaaa")} small`), null, "steer", null);
  } finally {
    db.close();
  }
  const said = readIn("s", dir) ?? [];
  assert.ok(said.some((one) => one.includes(`${M(1, "aaaaaa")} small`)), "a steer before a reply");
  assert.ok(said.some((one) => one.includes(`${M(5, "eeeeee")} tool`)), "a tool call is a reply too");
  assert.equal(said.some((one) => one.includes(M(10, "bbbbbb"))), false, "only a failed turn came after it");
  assert.equal(said.some((one) => one.includes(M(3, "cccccc"))), false, "no reply came after it");
  assert.equal(said.some((one) => one.includes(M(2, "dddddd"))), false, "no mark stands at the start of a line of it");
  assert.deepEqual(readIn("other", dir), [], "another session has none of it");
  assert.deepEqual(readIn("c", dir), [], "a copy behind the last reply is not a message that had one");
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
