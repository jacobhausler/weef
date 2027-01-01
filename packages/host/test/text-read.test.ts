// What became of the texts of a step: marks tell the same words apart, and status and the end notice say what was not read.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { agent, box, until } from "./support/box.ts";

type ReadCall = { readonly session: string };

function oracled(agents: object = { "*": {} }, module = "support/oracle-adapter.ts") {
  const at = box({}, { harnesses: { oracle: { module: join(import.meta.dirname, module) }, talker: { module: join(import.meta.dirname, "support/talker-adapter.ts") } } });
  const dir = join(at.home, "oracle");
  mkdirSync(dir, { recursive: true });
  const script = (next: object): void => { writeFileSync(join(dir, "script.json"), JSON.stringify({ agents: next })); };
  script(agents);
  const go = (name: string): void => { writeFileSync(join(dir, `${name}.go`), ""); };
  const deaf = (on: boolean): void => {
    const file = join(dir, "deaf");
    if (on) writeFileSync(file, "");
    else rmSync(file, { force: true });
  };
  const start = async (nodes: readonly object[], env: Record<string, string> = {}, root: object = {}): Promise<string> =>
    String((await at.weefAs(env, "run", at.graph(nodes, root), "--on", "oracle")).out.run);
  const show = async (run: string, detail = false): Promise<any> => at.ok("status", run, ...(detail ? ["--detail"] : []));
  const running = (run: string, step: string) => until(async () => (await show(run)).steps[step]?.state as string, (state) => state === "running");
  const over = async (run: string): Promise<void> => { await at.weef("wait", run); };
  const lines = (): readonly Record<string, any>[] => existsSync(join(dir, "messages.jsonl"))
    ? readFileSync(join(dir, "messages.jsonl"), "utf8").trim().split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, any>) : [];
  const reads = (): readonly ReadCall[] => existsSync(join(dir, "reads.jsonl"))
    ? readFileSync(join(dir, "reads.jsonl"), "utf8").trim().split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as ReadCall) : [];
  /** Makes the prompts of a run from the nth on what a weef from before the marks sends, for the agents that were shown them too. */
  const unmark = (run: string, from = 1): void => {
    const rounds = join(at.home, "runs", run, "rounds");
    const bare = (text: string): string => text.replace(/\[note \d+ [0-9a-f]{6}\] /gu, "");
    for (const name of readdirSync(rounds)) {
      const file = join(rounds, name, "prompt.json");
      const sent = JSON.parse(readFileSync(file, "utf8")) as { readonly nth: number; readonly text: string };
      if (sent.nth < from) continue;
      writeFileSync(file, JSON.stringify({ ...sent, text: bare(sent.text) }));
      writeFileSync(join(dir, "messages.jsonl"), lines().map((row) => `${JSON.stringify(row["text"] === sent.text ? { ...row, text: bare(sent.text) } : row)}\n`).join(""));
    }
  };
  return { ...at, dir, script, go, deaf, start, show, running, over, lines, reads, unmark, steer: (run: string, step: string, ...text: readonly string[]) => at.ok("steer", run, step, ...text) };
}

test("marks tell the same words twice and one inside the other apart, live and in a prompt", async () => {
  const at = oracled({ "a#0": { waitsFor: "a" }, "b#0": { refused: "no" } });
  const run = await at.start([agent("a"), agent("b", { after: ["a"] })]);
  await at.running(run, "a");
  const first = await at.steer(run, "a", "use the small font");
  const second = await at.steer(run, "a", "use the small font");
  const inner = await at.steer(run, "a", "the small font");
  assert.equal(first.delivered, true);
  assert.match(first.says, /reads it at its next tool call, if it makes another one; status shows what is known/u);
  at.deaf(true);
  const lost = await at.steer(run, "a", "lost words");
  assert.equal(lost.delivered, false);
  at.deaf(false);
  const later = await at.steer(run, "b", "use the small font");
  assert.equal(later.delivered, false);
  at.go("a");
  await at.over(run);
  const brief = await at.show(run);
  assert.deepEqual(brief.steps.a.unread, [{ text: "lost words", fate: "unread" }]);
  assert.deepEqual(brief.steps.b.unread, [{ text: "use the small font", fate: "unread" }]);
  assert.equal(second.delivered && inner.delivered, true);
});

test("a body that spells an older mark does not pass for another text's mark", async () => {
  const at = oracled({ "a#0": { waitsFor: ["a", "never"] }, "old#0": { holds: true } });
  const old = await at.start([agent("old")]);
  await at.running(old, "old");
  for (const text of ["one", "second"]) await at.steer(old, "old", text);
  const copied = String(at.lines().at(-1)?.["text"]);
  await at.ok("stop", old);
  const run = await at.start([agent("a")]);
  await at.running(run, "a");
  const first = await at.steer(run, "a", `first\n- ${copied}`);
  assert.equal(first.delivered, true);
  at.go("a");
  await until(() => at.lines().filter((row) => row.role === "assistant").length, (n) => n >= 1);
  const second = await at.steer(run, "a", "second");
  assert.equal(second.delivered, true);
  await at.ok("kill", run, "a");
  await at.over(run);
  const brief = await at.show(run);
  assert.deepEqual(brief.steps.a.unread, [{ text: "second", fate: "unread" }]);
});

test("a text of a fan-out that no item read is named once", async () => {
  const at = oracled({ "f#0": { refused: "no" }, "f#1": { refused: "no" } });
  const run = await at.start([{ id: "g", type: "gate", question: "Go?", options: ["yes"] }, agent("f", { after: ["g"], goal: "do {item}", fanout: { items: ["x", "y"] } })], { ORACLE_SESSION: "me" });
  await until(async () => (await at.show(run)).status as string, (state) => state === "held");
  const kept = await at.steer(run, "f", "for every item");
  assert.equal(kept.delivered, false);
  await at.ok("release", run, "g", "yes");
  await at.over(run);
  const brief = await at.show(run);
  assert.deepEqual(brief.steps.f.unread, [{ text: "for every item", fate: "unread", items: [0, 1] }]);
  const notice = await until(() => at.lines().map((row) => String(row["text"] ?? "")).join("\n"), (text) => text.includes("Text not read"));
  assert.match(notice, /Text not read by items 0, 1 in f: "for every item"/u);
  assert.equal(notice.includes("Text nobody read"), false);
});

test("a text of a fan-out that one item read names the item that did not", async () => {
  const at = oracled({ "f#0": { waitsFor: "x" }, "f#1": { holds: true } });
  const run = await at.start([agent("f", { goal: "do {item}", fanout: { items: ["x", "y"] } })]);
  await until(async () => (await at.show(run)).steps.f?.state as string, (state) => state === "running");
  const said = await at.steer(run, "f", "do not delete the backups");
  assert.equal(said.delivered, true);
  at.go("x");
  await until(() => at.lines().filter((row) => row.role === "assistant").length, (n) => n === 1);
  await at.ok("kill", run, "f");
  await at.over(run);
  const brief = await at.show(run);
  assert.deepEqual(brief.steps.f.unread, [{ text: "do not delete the backups", fate: "unread", items: [1] }]);
});

test("status --detail names the texts nobody read", async () => {
  const at = oracled({ "a#0": { holds: true } });
  const run = await at.start([agent("a")]);
  await at.running(run, "a");
  assert.equal((await at.steer(run, "a", "never looked at")).delivered, true);
  await at.ok("kill", run, "a");
  await at.over(run);
  const full = await at.show(run, true);
  assert.deepEqual(full.view.steps[0].unread, [{ text: "never looked at", fate: "unread" }]);
});

test("wait --detail names an unread text of a failed step when its owner asks", async () => {
  const at = oracled({ "a#0": { holds: true }, "b#0": { waitsFor: "b" } }, "support/oracle-no-talk-adapter.ts");
  const env = { ORACLE_SESSION: "me" };
  const run = await at.start([agent("a"), agent("b")], env);
  await at.running(run, "a");
  await at.running(run, "b");
  await at.weefAs(env, "steer", run, "a", "never looked at");
  await at.weefAs(env, "kill", run, "a");
  const waited = await at.weefAs(env, "wait", run, "--detail");
  assert.equal(waited.code, 0, waited.stderr);
  assert.deepEqual(waited.out.view.steps.find((step: { id: string }) => step.id === "a").unread, [{ text: "never looked at", fate: "unread" }]);
  at.go("b");
  await at.over(run);
});

test("without a way to read the books a hand-over is unknown, never read, and the notice says so", async () => {
  const at = oracled({ "a#0": { waitsFor: "a" } }, "support/oracle-no-read-adapter.ts");
  const run = await at.start([agent("a")], { ORACLE_SESSION: "me" });
  await at.running(run, "a");
  const said = await at.steer(run, "a", "still there");
  assert.equal(said.delivered, true);
  at.go("a");
  await at.over(run);
  const brief = await at.show(run);
  assert.deepEqual(brief.steps.a.unread, [{ text: "still there", fate: "unknown" }]);
  const notice = await until(() => at.lines().map((row) => String(row["text"] ?? "")).join("\n"), (text) => text.includes("The run is over"));
  assert.equal(notice.includes("Text nobody read"), false);
  assert.match(notice, /Text not known to be read in a: "still there"/u);
});

test("a text kept for a harness that takes no text is unread, not unknown", async () => {
  const at = oracled({ "a#0": { waitsFor: "a" } }, "support/oracle-no-talk-adapter.ts");
  const own = join(at.home, "own");
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, "chat-me"), "idle");
  const env = { TALKER_SESSION: "me", TALKER_HOME: own };
  const run = await at.start([agent("a")], env);
  await at.running(run, "a");
  const said = await at.steer(run, "a", "kept for later");
  assert.equal(said.delivered, false);
  assert.match(String(said.missed?.["a#0"]), /takes no text while an agent is at work/u);
  at.go("a");
  await at.over(run);
  const heard = await until(() => existsSync(join(own, "heard")) ? readFileSync(join(own, "heard"), "utf8").split("\n").filter((line) => line !== "").map((line) => String(JSON.parse(line)["text"] ?? "")).join("\n") : "", (text) => text.includes("The run is over"));
  assert.match(heard, /Text nobody read in a: "kept for later"/u);
});

test("a model tool call is a reply also when the turn fails after it", async () => {
  const at = oracled({ "a#0": { waitsFor: "a", tool: true, error: "model failed" } }, "support/oracle-no-read-adapter.ts");
  const run = await at.start([{ id: "g", type: "gate", question: "Go?", options: ["yes"] }, agent("a", { after: ["g"] })]);
  await until(async () => (await at.show(run)).status as string, (state) => state === "held");
  await at.steer(run, "a", "check the plan");
  await at.ok("release", run, "g", "yes");
  await at.running(run, "a");
  at.go("a");
  await at.over(run);
  const brief = await at.show(run);
  assert.equal(brief.steps.a.unread, undefined);
});

test("a text read in a later attempt is read, and the end notice does not call it unread", async () => {
  const at = oracled({ "a#0": { refused: "no" }, "a#0@1": { waitsFor: "a" } });
  const run = await at.start([{ id: "g", type: "gate", question: "Go?", options: ["yes"] }, agent("a", { after: ["g"] })], { ORACLE_SESSION: "me" });
  await until(async () => (await at.show(run)).status as string, (state) => state === "held");
  await at.steer(run, "a", "check the plan");
  await at.ok("release", run, "g", "yes");
  await until(async () => (await at.show(run)).status as string, (state) => state === "failed");
  at.go("a");
  assert.equal((await at.weef("retry", run)).code, 0);
  await at.over(run);
  const brief = await at.show(run);
  assert.equal(brief.steps.a.unread, undefined);
  const end = await until(() => at.lines().filter((row) => String(row["text"] ?? "").includes("The run is over: done")).map((row) => String(row["text"])).join("\n"), (text) => text.includes("The run is over: done"));
  assert.equal(end.includes("Text nobody read"), false);
});

test("a text read in an earlier attempt is read while the next one is at work", async () => {
  const at = oracled({ "a#0": { waitsFor: "a", error: "no" }, "a#0@1": { holds: true } });
  const run = await at.start([agent("a")]);
  await at.running(run, "a");
  await at.steer(run, "a", "check the plan");
  at.go("a");
  await at.over(run);
  assert.equal((await at.show(run)).steps.a.unread, undefined);
  assert.equal((await at.weef("retry", run)).code, 0);
  await at.running(run, "a");
  assert.equal((await at.show(run)).steps.a.unread, undefined);
  await at.ok("stop", run);
});

test("the end notice names the text nobody read, once", async () => {
  const at = oracled({ "a#0": { holds: true } });
  const env = { ORACLE_SESSION: "me" };
  const run = await at.start([agent("a")], env);
  await at.running(run, "a");
  assert.equal((await at.steer(run, "a", "never looked at")).delivered, true);
  await at.ok("kill", run, "a");
  await over(at.weef, run);
  const notice = await until(() => at.lines().map((row) => String(row["text"] ?? "")).join("\n"), (text) => text.includes("Text nobody read"));
  assert.match(notice, /Text nobody read in a: "never looked at"/u);
  assert.equal(notice.split("Text nobody read").length - 1, 1);
});

test("a warning told with a failure is not told again at the end", async () => {
  const at = oracled({ "a#0": { holds: true }, "b#0": { waitsFor: "b" } });
  const run = await at.start([agent("a"), agent("b")], { ORACLE_SESSION: "me" });
  await at.running(run, "a");
  await at.running(run, "b");
  await at.steer(run, "a", "never looked at");
  await at.ok("kill", run, "a");
  await until(() => at.lines().map((row) => String(row["text"] ?? "")).join("\n"), (text) => text.includes("Text nobody read"));
  at.go("b");
  await at.over(run);
  const all = await until(() => at.lines().map((row) => String(row["text"] ?? "")).join("\n"), (text) => text.includes("The run is over"));
  assert.equal(all.split("Text nobody read").length - 1, 1);
});

test("an unreadable prompt file leaves the fate unknown and status still answers", async () => {
  const at = oracled({ "a#0": { waitsFor: "a" } });
  const run = await at.start([{ id: "g", type: "gate", question: "Go?", options: ["yes"] }, agent("a", { after: ["g"] })], { ORACLE_SESSION: "me" });
  await until(async () => (await at.show(run)).status as string, (state) => state === "held");
  await at.steer(run, "a", "check the plan");
  await at.ok("release", run, "g", "yes");
  await at.running(run, "a");
  const rounds = join(at.home, "runs", run, "rounds");
  for (const name of readdirSync(rounds)) writeFileSync(join(rounds, name, "prompt.json"), "{\"text\":");
  at.go("a");
  await at.over(run);
  const notice = await until(() => at.lines().map((row) => String(row["text"] ?? "")).join("\n"), (text) => text.includes("The run is over"));
  assert.match(notice, /Text not known to be read in a: "check the plan"/u);
  assert.equal(notice.includes("Text nobody read"), false);
  const shown = await at.weef("status", run, "--detail");
  assert.equal(shown.code, 0, shown.stderr);
});

test("status asks a session once for its messages, however many marks the step has", async () => {
  const at = oracled({ "a#0": { waitsFor: "a" } });
  const run = await at.start([agent("a")]);
  await at.running(run, "a");
  for (const text of ["one", "two", "three"]) assert.equal((await at.steer(run, "a", text)).delivered, true);
  at.go("a");
  await at.over(run);
  const before = at.reads().length;
  await at.show(run);
  const calls = at.reads().slice(before);
  assert.equal(calls.length, 1);
  assert.equal(typeof calls[0]?.session, "string");
});

const over = async (weef: (verb: string, ...args: readonly string[]) => Promise<unknown>, run: string): Promise<void> => { await weef("wait", run); };

test("a text is read when a later round of its session got a reply", async () => {
  const at = oracled({ "a#0": [{ error: "503: overloaded" }, { waitsFor: "a" }] }, "support/oracle-no-talk-adapter.ts");
  const run = await at.start([{ id: "g", type: "gate", question: "Go?", options: ["yes"] }, agent("a", { after: ["g"], retry: { transient: 1, bounded: 0 } })]);
  await until(async () => (await at.show(run)).status as string, (state) => state === "held");
  assert.equal((await at.steer(run, "a", "check the plan")).delivered, false);
  await at.ok("release", run, "g", "yes");
  at.go("a");
  await at.over(run);
  const brief = await at.show(run);
  assert.equal(brief.steps.a.unread, undefined);
});

test("a text the store says was sent, whose mark no round carries, is not known", async () => {
  const at = oracled({ "a#0": { waitsFor: "a" } }, "support/oracle-no-talk-adapter.ts");
  const run = await at.start([{ id: "g", type: "gate", question: "Go?", options: ["yes"] }, agent("a", { after: ["g"] })]);
  await until(async () => (await at.show(run)).status as string, (state) => state === "held");
  await at.steer(run, "a", "checked the plan");
  await at.ok("release", run, "g", "yes");
  await at.running(run, "a");
  at.unmark(run);
  at.go("a");
  await at.over(run);
  const brief = await at.show(run);
  assert.deepEqual(brief.steps.a.unread, [{ text: "checked the plan", fate: "unknown" }]);
});

test("a read that throws leaves the text not known, and status and the notice still answer", async () => {
  const at = oracled({ "a#0": { holds: true } }, "support/oracle-bad-read-adapter.ts");
  const run = await at.start([agent("a")], { ORACLE_SESSION: "me" });
  await at.running(run, "a");
  assert.equal((await at.steer(run, "a", "still there")).delivered, true);
  await at.ok("kill", run, "a");
  await at.over(run);
  const brief = await at.show(run);
  assert.deepEqual(brief.steps.a.unread, [{ text: "still there", fate: "unknown" }]);
  const notice = await until(() => at.lines().map((row) => String(row["text"] ?? "")).join("\n"), (text) => text.includes("The run is over"));
  assert.match(notice, /Text not known to be read in a: "still there"/u);
  assert.equal(notice.includes("Text nobody read"), false);
});

test("the notice names the item of a fan-out that did not read a text the others read", async () => {
  const at = oracled({ "f#0": { waitsFor: "x" }, "f#1": { holds: true } });
  const run = await at.start([agent("f", { goal: "do {item}", fanout: { items: ["x", "y"] } })], { ORACLE_SESSION: "me" });
  await until(async () => (await at.show(run)).steps.f?.state as string, (state) => state === "running");
  assert.equal((await at.steer(run, "f", "do not delete the backups")).delivered, true);
  at.go("x");
  await until(() => at.lines().filter((row) => row.role === "assistant").length, (n) => n === 1);
  await at.ok("kill", run, "f");
  await at.over(run);
  const notice = await until(() => at.lines().map((row) => String(row["text"] ?? "")).join("\n"), (text) => text.includes("Text not read"));
  assert.match(notice, /Text not read by item 1 in f: "do not delete the backups"/u);
});

test("a text that a refused round carried is unread, though a later round of its session answered", async () => {
  const at = oracled({ "a#0": [{ tool: true, waitsFor: "a", error: "503: overloaded" }, { refused: "no" }, { waitsFor: "a" }] });
  const run = await at.start([{ id: "g", type: "gate", question: "Go?", options: ["yes"] }, agent("a", { after: ["g"], retry: { transient: 2, bounded: 0 } })], { ORACLE_SESSION: "me" });
  await until(async () => (await at.show(run)).status as string, (state) => state === "held");
  await at.ok("release", run, "g", "yes");
  await at.running(run, "a");
  at.deaf(true);
  assert.equal((await at.steer(run, "a", "still there")).delivered, false);
  at.deaf(false);
  at.go("a");
  await at.over(run);
  const brief = await at.show(run);
  assert.deepEqual(brief.steps.a.unread, [{ text: "still there", fate: "unread" }]);
  const notice = await until(() => at.lines().map((row) => String(row["text"] ?? "")).join("\n"), (text) => text.includes("The run is over"));
  assert.match(notice, /Text nobody read in a: "still there"/u);
});

test("a text whose prompt was refused is not known to be read without a way to read the books, though a later round of its session answered", async () => {
  const at = oracled({ "a#0": [{ waitsFor: "a", error: "503: overloaded" }, { refused: "503: overloaded" }, {}] }, "support/oracle-no-talk-adapter.ts");
  const run = await at.start([agent("a", { retry: { transient: 2, bounded: 0 } })]);
  await at.running(run, "a");
  assert.equal((await at.steer(run, "a", "check the plan")).delivered, false);
  at.go("a");
  await at.over(run);
  assert.equal(at.lines().some(({ text }) => String(text).includes("check the plan")), false, "no model saw it");
  assert.deepEqual((await at.show(run)).steps.a.unread, [{ text: "check the plan", fate: "unknown" }]);
});

test("a text in a prompt that got no reply is unread without a way to read the books, though another item answered", async () => {
  const at = oracled({ "f#0": { silent: true, error: "503: overloaded" }, "f#1": { waitsFor: "y" } }, "support/oracle-no-talk-adapter.ts");
  const run = await at.start([{ id: "g", type: "gate", question: "Go?", options: ["yes"] }, agent("f", { after: ["g"], goal: "do {item}", fanout: { items: ["x", "y"] } })], {}, { item_concurrency: 1 });
  await until(async () => (await at.show(run)).status as string, (state) => state === "held");
  assert.equal((await at.steer(run, "f", "for every item")).delivered, false);
  await at.ok("release", run, "g", "yes");
  await until(() => at.lines().filter((row) => row.role === "user").length, (n) => n >= 2);
  at.go("y");
  await at.over(run);
  const brief = await at.show(run);
  assert.deepEqual(brief.steps.f.unread, [{ text: "for every item", fate: "unread", items: [0] }]);
});

test("a text the store says was sent without its mark stays not known after a retry that was refused", async () => {
  const at = oracled({ "a#0": { waitsFor: "a", tool: true, error: "no" }, "a#0@1": { refused: "no" } });
  const run = await at.start([{ id: "g", type: "gate", question: "Go?", options: ["yes"] }, agent("a", { after: ["g"] })]);
  await until(async () => (await at.show(run)).status as string, (state) => state === "held");
  await at.steer(run, "a", "checked the plan");
  await at.ok("release", run, "g", "yes");
  await at.running(run, "a");
  // A text that a build before the mark sent stands in no prompt and in no message with its mark.
  await until(() => at.lines().length, (count) => count === 1);
  at.unmark(run);
  at.go("a");
  await until(async () => (await at.show(run)).status as string, (state) => state === "failed");
  assert.deepEqual((await at.show(run)).steps.a.unread, [{ text: "checked the plan", fate: "unknown" }]);
  assert.equal((await at.weef("retry", run)).code, 0);
  await at.over(run);
  assert.deepEqual((await at.show(run)).steps.a.unread, [{ text: "checked the plan", fate: "unknown" }]);
});

test("a fan-out says not known of the item that had the text live, without a way to read the books", async () => {
  const at = oracled({ "f#0": { waitsFor: "x" }, "f#1": { waitsFor: "x" } }, "support/oracle-no-read-adapter.ts");
  const run = await at.start([agent("f", { goal: "do {item}", fanout: { items: ["x", "y"] } })], { ORACLE_SESSION: "me" }, { item_concurrency: 1 });
  await until(async () => (await at.show(run)).steps.f?.state as string, (state) => state === "running");
  assert.equal((await at.steer(run, "f", "do not delete the backups")).delivered, true);
  at.go("x");
  await at.over(run);
  const brief = await at.show(run);
  assert.deepEqual(brief.steps.f.unread, [{ text: "do not delete the backups", fate: "unknown", items: [0] }]);
  const notice = await until(() => at.lines().map((row) => String(row["text"] ?? "")).join("\n"), (text) => text.includes("Text not known to be read"));
  assert.match(notice, /Text not known to be read by item 0 in f: "do not delete the backups"/u);
});

test("a text of a fan-out is not known to be read when that holds for one item, also when nobody read it at another", async () => {
  const at = oracled({ "f#0": { waitsFor: "x" }, "f#1": { refused: "no" } }, "support/oracle-no-read-adapter.ts");
  const run = await at.start([agent("f", { goal: "do {item}", fanout: { items: ["x", "y"] } })], { ORACLE_SESSION: "me" }, { item_concurrency: 1 });
  await until(async () => (await at.show(run)).steps.f?.state as string, (state) => state === "running");
  assert.equal((await at.steer(run, "f", "do not delete the backups")).delivered, true);
  at.go("x");
  await at.over(run);
  assert.deepEqual((await at.show(run)).steps.f.unread, [{ text: "do not delete the backups", fate: "unknown", items: [0, 1] }]);
});

test("a step that waits again after an amendment keeps what its agents have read, a fan-out too, also with another list", async () => {
  const at = oracled({ "a#0": { waitsFor: "a" }, "a#0@1": { waitsFor: "again" }, "a#0@2": { refused: "no" } });
  const run = await at.start([agent("a"), agent("b", { after: ["a"] }), agent("f", { after: ["a"], goal: "do {item}", fanout: { items: ["x", "y"] } })], { ORACLE_SESSION: "me" });
  await at.running(run, "a");
  for (const step of ["b", "f"]) await at.steer(run, step, "check the plan");
  at.go("a");
  await at.over(run);
  const unread = async (): Promise<unknown> => { const { b, f } = (await at.show(run)).steps; return [b.unread, f.unread]; };
  assert.deepEqual(await unread(), [undefined, undefined]);
  const amend = (nodes: object) => at.ok("amend", run, "--patch", at.file("patch.json", { nodes }), "--accept", "*");
  await amend({ a: { goal: "Do a anew." } });
  await at.running(run, "a");
  assert.deepEqual(await unread(), [undefined, undefined]);
  // A text that comes now has reached nobody yet.
  await at.steer(run, "f", "and be brief");
  const late = [undefined, [{ text: "and be brief", fate: "unread" }]];
  assert.deepEqual(await unread(), late);
  await amend({ a: { goal: "Do a once more." }, f: { fanout: { items: ["v", "w", "z"] } } });
  await at.over(run);
  assert.deepEqual(await unread(), late);
  const notice = await until(() => at.lines().map((row) => String(row["text"] ?? "")).find((text) => text.includes("The run is over: failed")), (text) => text !== undefined);
  assert.deepEqual(notice?.split("\n").filter((line) => line.startsWith("Text ")), ['Text nobody read in f: "and be brief"']);
});

test("a text that an older weef sent once more without its mark, in a new conversation of the same agent, is not known", async () => {
  const at = oracled({ "a#0": [{ refused: "503: overloaded" }, { waitsFor: "a" }] });
  const run = await at.start([{ id: "g", type: "gate", question: "Go?", options: ["yes"] }, agent("a", { after: ["g"], retry: { transient: 1, bounded: 0 } })]);
  await until(async () => (await at.show(run)).status as string, (state) => state === "held");
  for (const text of ["check the plan", "two\nlines"]) await at.steer(run, "a", text);
  await at.ok("release", run, "g", "yes");
  await until(() => at.lines().length, (count) => count === 1);
  at.unmark(run, 2);
  at.go("a");
  await at.over(run);
  assert.deepEqual((await at.show(run)).steps.a.unread, [{ text: "check the plan", fate: "unknown" }, { text: "two\nlines", fate: "unknown" }]);
});

test("without a way to read the books a text is not known when the reply to it broke off, and unread when the request was refused", async () => {
  const at = oracled({ "words#0": { error: "terminated" }, "silent#0": { breaks: "stream disconnected" }, "refused#0": { refused: "503: overloaded" } }, "support/oracle-no-talk-adapter.ts");
  const steps = ["words", "silent", "refused"];
  const run = await at.start([{ id: "g", type: "gate", question: "Go?", options: ["yes"] }, ...steps.map((id) => agent(id, { after: ["g"] }))]);
  await until(async () => (await at.show(run)).status as string, (state) => state === "held");
  for (const step of steps) await at.steer(run, step, "check the plan");
  await at.ok("release", run, "g", "yes");
  await at.over(run);
  const shown = (await at.show(run)).steps;
  assert.deepEqual(steps.map((step) => shown[step].unread), ["unknown", "unknown", "unread"].map((fate) => [{ text: "check the plan", fate }]));
});

/** Loaded into one weef: every store that it opens after the first `most` is one that cannot be read. */
const shutAfter = (most: number): string => `--preload data:text/javascript,${encodeURIComponent(`import { DatabaseSync } from "node:sqlite";
const real = DatabaseSync.prototype.prepare;
const seen = new WeakSet();
let opened = 0;
DatabaseSync.prototype.prepare = function (sql) {
  if (!seen.has(this)) { seen.add(this); opened += 1; }
  if (opened > ${String(most)}) throw new Error("disk I/O error");
  return real.call(this, sql);
};`)}`;

test("a store that cannot be opened to see its texts is said, not taken for one whose texts were all read, and its news stays news", async () => {
  const at = oracled({ "a#0": { holds: true } }, "support/oracle-no-talk-adapter.ts");
  const me = { ORACLE_SESSION: "me" };
  const run = await at.start([agent("a")], me);
  await at.running(run, "a");
  await at.steer(run, "a", "never looked at");
  await at.ok("kill", run, "a");
  await at.over(run);
  let refused = 0;
  for (const most of [0, 1, 2, 3]) {
    const { code, out } = await at.weefAs({ ...me, BUN_OPTIONS: shutAfter(most) }, "status", run);
    if (code === 0) assert.deepEqual(out.steps.a.unread, [{ text: "never looked at", fate: "unread" }], `${String(most)} opened`);
    else {
      refused += 1;
      assert.match(out.refused.error, /run\.sqlite cannot be read: disk I\/O error/u);
    }
  }
  assert.ok(refused > 1, String(refused));
  assert.match((await at.weefAs(me, "inbox")).out.text, /The run is over: failed.*Text nobody read in a: "never looked at"/su);
});

function rngOf(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("for any texts sent to an agent at any moment, status calls a text read exactly when a reply came after it reached the agent", { timeout: 60_000 }, async () => {
  const pool = ["use the small font", "the small font", "use the small font and the wide margin", "use the small font\n- and no colour"];
  await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(async (seed) => {
    const rng = rngOf(seed);
    const replies = rng() < 0.75;
    const pick = (): string => pool[Math.floor(rng() * pool.length)] as string;
    const pending = Array.from({ length: 1 + Math.floor(rng() * 2) }, pick);
    const pair = pick();
    const before = [pick(), pair];
    const after = [pair, pick()];
    const allLive = [...before, ...after];
    const pairAt = before.length - 1;
    const candidates = allLive.map((_, index) => index).filter((index) => index !== pairAt);
    const deafAt = rng() < 0.5 ? candidates[Math.floor(rng() * candidates.length)] as number : -1;
    const at = oracled({ "a#0": replies ? { waitsFor: ["a", "never"] } : { holds: true } });
    const run = await at.start([{ id: "g", type: "gate", question: "Go?", options: ["yes"] }, agent("a", { after: ["g"] })]);
    await until(async () => (await at.show(run)).status as string, (state) => state === "held");
    const expected: { text: string; fate: string }[] = [];
    for (const text of pending) {
      await at.steer(run, "a", text);
      expected.push({ text, fate: replies ? "read" : "unread" });
    }
    await at.ok("release", run, "g", "yes");
    await at.running(run, "a");
    const delivered: string[] = [];
    let index = 0;
    const send = async (text: string): Promise<void> => {
      const deaf = index === deafAt;
      if (deaf) at.deaf(true);
      const said = await at.steer(run, "a", text);
      at.deaf(false);
      assert.equal(said.delivered, !deaf, `seed ${String(seed)} live ${String(index)}`);
      if (!deaf) delivered.push(text);
      expected.push({ text, fate: replies && index < before.length && !deaf ? "read" : "unread" });
      index += 1;
    };
    for (const text of before) await send(text);
    if (replies) {
      at.go("a");
      await until(() => at.lines().filter((row) => row.role === "assistant").length, (count) => count >= 1);
    }
    for (const text of after) await send(text);
    await at.ok("kill", run, "a");
    await at.over(run);
    const rows = at.lines();
    const liveRows = rows.filter((row) => row.role === "user" && /^\[note \d+ [0-9a-f]{6}\] /u.test(String(row["text"] ?? "")));
    assert.deepEqual(liveRows.map((row) => String(row["text"]).replace(/^\[note \d+ [0-9a-f]{6}\] /u, "")), delivered, `seed ${String(seed)} bodies`);
    const promptRow = rows.find((row) => row.role === "user" && String(row["text"] ?? "").startsWith("Do a."));
    assert.ok(promptRow !== undefined, `seed ${String(seed)}: the prompt was shown`);
    for (const text of pending) assert.ok(String(promptRow["text"]).includes(text), `seed ${String(seed)}: prompt misses ${text}`);
    const brief = await at.show(run);
    assert.deepEqual((brief.steps.a.unread ?? []).map((one: { text: string; fate: string }) => ({ text: one.text, fate: one.fate })), expected.filter((one) => one.fate !== "read"), `seed ${String(seed)}`);
  }));
});
