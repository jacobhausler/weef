import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonObject } from "../src/grammar/types.ts";
import { hostEnv, next, open, want, type Host, type Prompt, type Round, type Run, type Turn } from "../src/index.ts";

const GOAL = "Write 1 2 3 to out.txt, calling a tool for each number.";

const userTurn = (text: string): Turn => ({ role: "user", parts: [{ kind: "text", text }], answered: true, inputTokens: 0 });
const callTurn: Turn = { role: "assistant", parts: [{ kind: "toolCall" }], answered: true, inputTokens: 10 };
const resultTurn: Turn = { role: "tool", parts: [{ kind: "text", text: "ok" }], answered: true, inputTokens: 0 };

function opened(graph: JsonObject, resumes?: boolean) {
  const runDir = mkdtempSync(join(tmpdir(), "weef-told-"));
  let nowMs = 0;
  const counts = new Map<string, number>();
  const files = { read: () => undefined, count: (dir: string) => counts.get(dir) ?? 0, answer: () => undefined };
  const at = (ms: number): Host => ({
    nowMs: Math.max(nowMs, ms), draw: () => 0, files,
    ...(resumes === undefined ? {} : { resumes: () => resumes }),
  });
  const keep = (ms: number): void => { nowMs = Math.max(nowMs, ms); };
  const door = open({ name: "told-of-limit", ...graph }, { env: hostEnv(), runDir, model: { provider: "p", modelId: "m" } }, at(0));
  assert.ok("run" in door, JSON.stringify(door));
  return { run: door.run, at, keep, counts };
}

function onlyPrompt(run: Run): Prompt {
  const prompts = want(run).prompts;
  assert.equal(prompts.length, 1, JSON.stringify(want(run).prompts));
  return prompts[0] as Prompt;
}

const row = (run: Run, id: string): JsonObject =>
  (want(run).records as unknown as Record<string, JsonObject>)[id] ?? assert.fail(`no record for ${id}`);

/** A wall death with tool progress, then the re-drive prompt it earns. */
function wallRedrive(turns: (first: Prompt) => readonly Turn[], resumes?: boolean) {
  const { run: start, at, keep, counts } = opened({ nodes: [{ id: "a", type: "agent", goal: GOAL, timeout: 5 }] }, resumes);
  const first = onlyPrompt(start);
  const running: Round = { state: "running", turns: turns(first) };
  const walled = next(start, { rounds: { [first.id]: running } }, at(5000));
  const wake = want(walled).wakeAtMs;
  assert.ok(wake !== undefined, "the re-drive has a wait");
  keep(wake);
  const secondRun = next(walled, { rounds: { [first.id]: running } }, at(wake));
  return { first, secondRun, second: onlyPrompt(secondRun), at, keep, counts };
}

/** A death with tool progress that earns a bounded re-drive, and the prompt it gets. */
function boundedRedrive(death: NonNullable<Extract<Round, { state: "ended" }>["death"]>, turns: readonly Turn[] = []) {
  const { run: start, at, keep } = opened({ nodes: [{ id: "a", type: "agent", goal: GOAL, timeout: 7 }] });
  const first = onlyPrompt(start);
  const died: Round = { state: "ended", endedAtMs: 1000, turns: [...turns, userTurn(first.text), callTurn, resultTurn], death };
  const after = next(start, { rounds: { [first.id]: died } }, at(1000));
  const wake = want(after).wakeAtMs ?? assert.fail("the re-drive has a wait");
  keep(wake);
  const second = onlyPrompt(next(after, { rounds: { [first.id]: died } }, at(wake)));
  return { first, second };
}

test("after a time limit the re-drive quotes the record, its time, and where to go on", () => {
  const { first, second, secondRun } = wallRedrive((p) => [userTurn(p.text), callTurn]);
  assert.notEqual(second.text, first.text, "the task went out again");
  assert.ok(!second.text.includes(GOAL), second.text);
  for (const said of [
    "The last round ended early: timeout after 5s (declared 5s, died at effective 5s).",
    "You have 5s again.",
    "Do not start over: continue from where you were.",
  ]) assert.ok(second.text.includes(said), `${JSON.stringify(said)} is missing: ${second.text}`);
  assert.ok(!second.text.includes("new session"), second.text);
  assert.ok(!second.text.includes("cut off"), `the note says nothing of its own about the cut: ${second.text}`);
  assert.equal(want(secondRun).wakeAtMs, 15_000, "the second try has the whole wall again");
});

test("a new session names its folder and what is there, and carries the whole task", () => {
  const { run: start, at, keep, counts } = opened({ nodes: [{ id: "a", type: "agent", goal: GOAL, timeout: 5 }] }, false);
  const first = onlyPrompt(start);
  counts.set(first.launch.workDir, 3);
  const running: Round = { state: "running", turns: [userTurn(first.text), callTurn] };
  const walled = next(start, { rounds: { [first.id]: running } }, at(5000));
  const wake = want(walled).wakeAtMs ?? assert.fail("no wait");
  keep(wake);
  const prompt = onlyPrompt(next(walled, { rounds: { [first.id]: running } }, at(wake)));
  for (const said of [
    "This is a new session",
    `Your working directory is ${first.launch.workDir}`,
    "3 files",
    GOAL,
    "The last round ended early: timeout after 5s (declared 5s, died at effective 5s).",
  ]) assert.ok(prompt.text.includes(said), `${JSON.stringify(said)} is missing: ${prompt.text}`);
  assert.ok(!prompt.text.includes("Do not start over"), prompt.text);
  assert.ok(prompt.text.endsWith(`\n\n${first.text}`), prompt.text);
});

test("a new session that holds no files says so", () => {
  const { run: start, at, keep } = opened({ nodes: [{ id: "a", type: "agent", goal: GOAL, timeout: 5 }] }, false);
  const first = onlyPrompt(start);
  const running: Round = { state: "running", turns: [userTurn(first.text), callTurn] };
  const walled = next(start, { rounds: { [first.id]: running } }, at(5000));
  const wake = want(walled).wakeAtMs ?? assert.fail("no wait");
  keep(wake);
  const prompt = onlyPrompt(next(walled, { rounds: { [first.id]: running } }, at(wake)));
  assert.ok(prompt.text.includes("it holds no files from the attempt so far"), prompt.text);
});

test("a connection error with tool progress quotes the record once and gives the time", () => {
  const { second } = boundedRedrive({ kind: "model-error", detail: "connection error." });
  for (const said of [
    "The last round ended early: model error: connection error.",
    "You have 7s again.",
    "Do not start over: continue from where you were.",
  ]) assert.ok(second.text.includes(said), `${JSON.stringify(said)} is missing: ${second.text}`);
  assert.ok(!second.text.includes("error.."), second.text);
});

test("mixed markers in an error of the provider are quoted whole and no cause is guessed", () => {
  const { second } = boundedRedrive({ kind: "model-error", detail: "rate limit reached\nconnection error.", cause: 503 });
  assert.ok(second.text.includes("The last round ended early: model error: rate limit reached | connection error."), second.text);
});

test("of a program that exited the note has the code alone, whatever it printed", () => {
  const capture = "connection error.\nError: could not read the config file at line 3: mapping values are not allowed";
  const { second } = boundedRedrive({ kind: "exit", code: 2, capture });
  assert.ok(second.text.startsWith("The last round ended early: child exited rc=2. You have 7s again."), second.text);
  assert.doesNotMatch(second.text, /connection|config file/u);
});

test("an exit over its config file is unknown: no note with tool progress, the whole task without a reply", () => {
  const capture = "Error: could not read the config file at line 3: mapping values are not allowed in this context";
  const graph = { nodes: [{ id: "a", type: "agent", goal: GOAL, timeout: 7 }] };
  // With tool progress the death is not a bounded-class one: the step fails and nothing is asked with a note.
  {
    const { run: start, at } = opened(graph);
    const first = onlyPrompt(start);
    const died: Round = { state: "ended", endedAtMs: 1000, turns: [userTurn(first.text), callTurn], death: { kind: "exit", code: 2, capture } };
    const ended = next(start, { rounds: { [first.id]: died } }, at(1000));
    assert.deepEqual(want(ended).prompts, []);
    assert.equal(want(ended).wakeAtMs, undefined, "an unclassified exit is terminal, with no retry wake");
    const record = row(ended, "a");
    assert.deepEqual([record["status"], record["errorClass"], record["attempts"]], ["failed", "unknown", 1], JSON.stringify(record));
  }
  // With no reply it goes the free retry with the whole task and no note.
  {
    const { run: start, at, keep } = opened(graph);
    const first = onlyPrompt(start);
    const died: Round = { state: "ended", endedAtMs: 1000, turns: [userTurn(first.text)], death: { kind: "exit", code: 2, capture } };
    const after = next(start, { rounds: { [first.id]: died } }, at(1000));
    const wake = want(after).wakeAtMs ?? assert.fail("the free retry has a wait");
    keep(wake);
    const second = onlyPrompt(next(after, { rounds: { [first.id]: died } }, at(wake)));
    assert.equal(second.text, first.text, "the whole task goes out again without a note");
  }
});

test("after an interruption the re-admit quotes the record, and a round that did nothing gets the first prompt", () => {
  const graph = { nodes: [{ id: "a", type: "agent", goal: GOAL, timeout: 30 }] };
  const died = (text: string, turns: (t: string) => readonly Turn[]): Round =>
    ({ state: "ended", endedAtMs: 1000, turns: turns(text), death: { kind: "interrupted", detail: "killed" } });
  // It worked: the re-admit quotes the interruption, how much time is left, and not to start over.
  {
    const { run: start, at } = opened(graph);
    const first = onlyPrompt(start);
    const second = onlyPrompt(next(start, { rounds: { [first.id]: died(first.text, (t) => [userTurn(t), callTurn]) } }, at(1000)));
    assert.equal(second.id, "a#0/2");
    for (const said of [
      "The last round ended early: child interrupted: killed.",
      "You have 29s left.",
      "Do not start over: continue from where you were.",
    ]) assert.ok(second.text.includes(said), `${JSON.stringify(said)} is missing: ${second.text}`);
  }
  // A new session names its folder and carries the whole task.
  {
    const { run: start, at, counts } = opened(graph, false);
    const first = onlyPrompt(start);
    counts.set(first.launch.workDir, 2);
    const second = onlyPrompt(next(start, { rounds: { [first.id]: died(first.text, (t) => [userTurn(t), callTurn]) } }, at(1000)));
    for (const said of ["This is a new session", `Your working directory is ${first.launch.workDir}`, "2 files", GOAL]) {
      assert.ok(second.text.includes(said), `${JSON.stringify(said)} is missing: ${second.text}`);
    }
  }
  // It had done nothing yet: the first prompt goes out unchanged.
  {
    const { run: start, at } = opened(graph);
    const first = onlyPrompt(start);
    const second = onlyPrompt(next(start, { rounds: { [first.id]: died(first.text, (t) => [userTurn(t)]) } }, at(1000)));
    assert.equal(second.id, "a#0/2");
    assert.equal(second.text, first.text);
  }
  // An empty unanswered placeholder is no reply; partial text and a tool call that started are.
  for (const [label, placeholder, replied] of [
    ["empty", { role: "assistant", parts: [], answered: false, inputTokens: 0 }, false],
    ["partial text", { role: "assistant", parts: [{ kind: "text", text: "part" }], answered: false, inputTokens: 0 }, true],
    ["open tool", { role: "assistant", parts: [{ kind: "toolCall" }], answered: false, inputTokens: 0 }, true],
  ] as const) {
    const { run: start, at } = opened(graph);
    const first = onlyPrompt(start);
    const second = onlyPrompt(next(start, { rounds: { [first.id]: died(first.text, (t) => [userTurn(t), placeholder as Turn]) } }, at(1000)));
    if (replied) assert.ok(second.text.includes("The last round ended early: child interrupted: killed."), `${label}: ${second.text}`);
    else assert.equal(second.text, first.text, `${label}: a placeholder gets the first prompt again`);
  }
});

test("an interruption with less than a second left says so and keeps the deadline it already had", () => {
  const graph = { nodes: [{ id: "a", type: "agent", goal: GOAL, timeout: 10 }] };
  for (const [nowMs, said] of [[9999, "You have less than a second left."], [9000, "You have 1s left."]] as const) {
    const { run: start, at } = opened(graph);
    const first = onlyPrompt(start);
    const died: Round = { state: "ended", endedAtMs: nowMs, turns: [userTurn(first.text), callTurn], death: { kind: "interrupted", detail: "killed" } };
    const secondRun = next(start, { rounds: { [first.id]: died } }, at(nowMs));
    const second = onlyPrompt(secondRun);
    assert.ok(second.text.includes(said), `${String(nowMs)}ms: ${JSON.stringify(said)} is missing: ${second.text}`);
    assert.ok(second.text.includes("The last round ended early: child interrupted: killed."), second.text);
    assert.equal(want(secondRun).wakeAtMs, 10_000, "the wall is still the deadline it already had");
  }
});
