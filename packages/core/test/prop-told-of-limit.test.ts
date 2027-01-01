// Over generated deaths: the next prompt of an agent that is asked again names the kind of the end and its code, says how
// much time it has when the prompt goes out, tells a new session its folder and how many files are in it, and always
// carries the whole task, as does what a wait has stored of it; a round that did nothing gets the first prompt again.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonObject } from "../src/grammar/types.ts";
import { hostEnv, next, open, want, type Host, type Prompt, type Round, type Run, type Turn } from "../src/index.ts";
import { rng, type Rng } from "./support/gen.ts";

const GOAL = "Write 1 2 3 to out.txt, calling a tool for each number.";
const WALLS = [2, 2.5, 5, 7, 30, 120] as const;
const CAUSES = ["wall", "turns", "cap", "tool-limit", "transport", "throttle", "malformed", "interrupted", "interrupted-idle", "placeholder"] as const;
type Cause = (typeof CAUSES)[number];

const userTurn = (text: string): Turn => ({ role: "user", parts: [{ kind: "text", text }], answered: true, inputTokens: 0 });
const callTurn: Turn = { role: "assistant", parts: [{ kind: "toolCall" }], answered: true, inputTokens: 10 };
const resultTurn: Turn = { role: "tool", parts: [{ kind: "text", text: "ok" }], answered: true, inputTokens: 0 };
const emptyUnanswered: Turn = { role: "assistant", parts: [], answered: false, inputTokens: 0 };

type Case = {
  readonly wallS: number;
  readonly resumes: boolean;
  readonly files: number;
  readonly cause: Cause;
  readonly turnsLimit: number;
};

function genCase(r: Rng): Case {
  return { wallS: r.pick(WALLS), resumes: r.chance(0.5), files: r.int(6), cause: r.pick(CAUSES), turnsLimit: r.int(9) + 1 };
}

function opened(graph: JsonObject, resumes: boolean, counts: Map<string, number>, runDir: string) {
  let nowMs = 0;
  const files = {
    read: () => Buffer.from("secret file content that must never be pasted"),
    count: (dir: string) => counts.get(dir) ?? 0,
    answer: () => undefined,
  };
  const at = (ms: number): Host => ({ nowMs: Math.max(nowMs, ms), draw: () => 0, files, resumes: () => resumes });
  const keep = (ms: number): void => { nowMs = Math.max(nowMs, ms); };
  const door = open(graph, { env: hostEnv(), runDir, model: { provider: "p", modelId: "m" } }, at(0));
  assert.ok("run" in door, JSON.stringify(door));
  return { run: door.run, at, keep };
}

function onlyPrompt(run: Run): Prompt {
  const prompts = want(run).prompts;
  assert.equal(prompts.length, 1, JSON.stringify(want(run).prompts));
  return prompts[0] as Prompt;
}

/** A weef from before this note sends the text that a wait has stored, and nothing beside it. */
function hasTask(run: Run, first: Prompt, label: string): void {
  const child = run.children["a#0" as never] as { readonly agent: { readonly waiting: string; readonly note?: string } } | undefined;
  assert.ok(child?.agent.waiting === "backoff" && child.agent.note !== undefined, `${label}: a wait with a note: ${JSON.stringify(child)}`);
  assert.ok(child.agent.note.endsWith(`\n\n${first.text}`), `${label}: a stored note without the task: ${child.agent.note}`);
}

const countText = (n: number): string => (n === 0 ? "no files" : `${String(n)} file${n === 1 ? "" : "s"}`);

/** The phrase the note names the end by, written apart from the engine. */
function endOf(c: Case): string {
  switch (c.cause) {
    case "wall":
      return `timeout after ${String(c.wallS)}s`;
    case "turns":
      return `turn limit after ${String(c.turnsLimit)} turns; you have as many again, so finish with what you have and give your answer`;
    case "cap":
    case "tool-limit":
      return "exit code 1";
    case "transport":
      return "model error, code 503";
    case "throttle":
      return "model error, code 429";
    case "malformed":
      return "exit code 1";
    case "interrupted":
    case "interrupted-idle":
    case "placeholder":
      return "interrupted";
  }
}

test("a re-driven agent names the end, its time and where to go on, and carries the whole task", () => {
  const runDir = mkdtempSync(join(tmpdir(), "weef-prop-told-"));
  const seen: Record<string, number> = {};
  for (let seed = 1; seed <= 140; seed += 1) {
    const c = genCase(rng(seed));
    seen[c.cause] = (seen[c.cause] ?? 0) + 1;
    const counts = new Map<string, number>();
    const graph: JsonObject = { name: "told", nodes: [{ id: "a", type: "agent", goal: GOAL, timeout: c.wallS }] };
    const { run: start, at, keep } = opened(graph, c.resumes, counts, runDir);
    const first = onlyPrompt(start);
    counts.set(first.launch.workDir, c.files);
    const label = `${JSON.stringify(c)} seed ${String(seed)}`;
    const wallMs = c.wallS * 1000;

    if (c.cause === "interrupted-idle" || c.cause === "placeholder") {
      const turns = c.cause === "placeholder" ? [userTurn(first.text), emptyUnanswered] : [userTurn(first.text)];
      const died: Round = { state: "ended", endedAtMs: 1000, turns, death: { kind: "interrupted", detail: "killed" } };
      const secondRun = next(start, { rounds: { [first.id]: died } }, at(1000));
      const second = onlyPrompt(secondRun);
      assert.notEqual(second.id, first.id, label);
      assert.equal(second.text, first.text, `${label}: a round that did nothing gets the first prompt again`);
      assert.equal(want(secondRun).wakeAtMs, wallMs, `${label}: its wall is not restarted`);
      continue;
    }

    let secondRun: Run;
    let wake: number;
    if (c.cause === "wall") {
      const running: Round = { state: "running", turns: [userTurn(first.text), callTurn, resultTurn] };
      const walled = next(start, { rounds: { [first.id]: running } }, at(wallMs));
      wake = want(walled).wakeAtMs ?? assert.fail(`${label}: the re-drive has no wait`);
      hasTask(walled, first, label);
      keep(wake);
      secondRun = next(walled, { rounds: { [first.id]: running } }, at(wake));
    } else {
      const death: NonNullable<Extract<Round, { state: "ended" }>["death"]> = c.cause === "turns" ? { kind: "turn-limit", turns: c.turnsLimit }
        : c.cause === "cap" ? { kind: "exit", code: 1, capture: "Error code: 422 - turn limit reached" }
        : c.cause === "tool-limit" ? { kind: "exit", code: 1, capture: "Error code: 422 - tool-call limit reached" }
        : c.cause === "transport" ? { kind: "model-error", detail: "service unavailable", cause: 503 }
        : c.cause === "throttle" ? { kind: "model-error", detail: "rate limit reached, try again in 12s", cause: 429 }
        : c.cause === "malformed" ? { kind: "exit", code: 1, capture: '<invoke name="terminal">{"command":"ls"}</invoke>' }
        : { kind: "interrupted", detail: "killed" };
      const died: Round = { state: "ended", endedAtMs: 1000, turns: [userTurn(first.text), callTurn, resultTurn], death };
      const after = next(start, { rounds: { [first.id]: died } }, at(1000));
      wake = want(after).wakeAtMs ?? assert.fail(`${label}: the re-drive has no wait`);
      if (c.cause === "interrupted") secondRun = after;
      else {
        hasTask(after, first, label);
        keep(wake);
        secondRun = next(after, { rounds: { [first.id]: died } }, at(wake));
      }
    }
    const second = onlyPrompt(secondRun);
    assert.notEqual(second.id, first.id, label);
    const end = endOf(c);
    assert.ok(second.text.startsWith(`The last round ended early: ${end}. `), `${label}: ${second.text}`);
    for (const other of CAUSES.filter((one) => one !== c.cause)) {
      const text = other === "interrupted-idle" || other === "placeholder" || other === "interrupted" ? undefined : endOf({ ...c, cause: other });
      if (text !== undefined && text !== end) assert.ok(!second.text.includes(text), `${label}: another end is named (${text}): ${second.text}`);
    }
    const time = c.cause === "interrupted"
      ? wallMs - 1000 < 1000 ? "You have less than a second left." : `You have ${String(Math.floor((wallMs - 1000) / 1000))}s left.`
      : `You have ${String(c.wallS)}s again.`;
    assert.ok(second.text.includes(time), `${label}: ${JSON.stringify(time)} is missing: ${second.text}`);
    if (c.resumes) {
      assert.ok(second.text.includes("Do not start over: continue from where you were."), `${label}: ${second.text}`);
      assert.ok(!second.text.includes("This is a new session"), label);
    } else {
      const where = `This is a new session: your working directory is ${first.launch.workDir}, and it holds ${countText(c.files)} from the attempt so far.`;
      assert.ok(second.text.includes(where), `${label}: ${JSON.stringify(where)} is missing: ${second.text}`);
      assert.ok(!second.text.includes("Do not start over"), `${label}: a new session is told to carry on`);
    }
    assert.ok(second.text.endsWith(`\n\n${first.text}`), `${label}: the whole task follows the note`);
    assert.ok(!second.text.includes("secret file"), `file content never goes into the prompt: ${second.text}`);
    assert.doesNotMatch(second.text, /Error code|<invoke/u, `${label}: what a program printed never goes into the prompt`);
    if (c.cause === "interrupted") {
      assert.equal(want(secondRun).wakeAtMs, wallMs, `${label}: it says the time left against its own wall`);
    } else {
      assert.equal(want(secondRun).wakeAtMs, wake + wallMs, `${label}: a paid retry gets the whole wall again`);
    }
  }
  for (const cause of CAUSES) assert.ok((seen[cause] ?? 0) > 0, `the generated cases never reached ${cause}: ${JSON.stringify(seen)}`);
});
