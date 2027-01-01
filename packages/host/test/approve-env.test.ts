// A yes to a check may name the variables that it is for. The check gets those and no other, and a later yes can only add to them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as Effect from "effect/Effect";
import { hostEnv, localFiles, open, type Probe } from "@weefco/weef-core";
import { rng } from "../../core/test/support/gen.ts";
import { allowedIn, idIn, type Yes } from "../src/approval.ts";
import { runCheck } from "../src/exec.ts";
import { createStore, openStore } from "../src/store.ts";
import { box, CLI, until } from "./support/box.ts";

const SEED = Number(process.env["GAUNTLET_SEED"] ?? "20261231") >>> 0;
const CASES = Number(process.env["GAUNTLET_CASES"] ?? "60");

/** Set here, each to a value that no name has in it. */
const NAMES = ["WEEF_T_A", "WEEF_T_B", "WEEF_T_C", "WEEF_T_D"];
const VALUE = "hidden-value";

test("a check gets what the yeses to it name together, all once one names none, and says what it did not get", async (t) => {
  for (const name of NAMES) process.env[name] = VALUE;
  // More than anybody wants to read, and before the others in the order of the alphabet.
  const crowd = ["E", "SH", ...Array.from({ length: 300 }, (_, nth) => `A_CROWD_${String(nth)}`)];
  for (const name of crowd) process.env[name] = VALUE;
  const home = mkdtempSync(join(tmpdir(), "weef-approve-env-"));
  t.after(() => { rmSync(home, { recursive: true, force: true }); for (const name of [...NAMES, ...crowd]) delete process.env[name]; });
  const tells = ["/bin/sh", "-c", `for n in ${NAMES.join(" ")}; do eval "v=\\$$n"; [ -z "$v" ] || echo "$n"; done; [ -n "$PATH" ] && [ "$WEEF_RUN" = one ] || echo broken; exit 1`];
  const graph = { name: "g", nodes: [
    { id: "go", type: "gate", wait: { until_argv: tells } }, { id: "other", type: "gate", wait: { until_argv: ["/usr/bin/true"] } },
    { id: "x", type: "exec", argv: ["/usr/bin/true"], env: ["WEEF_T_A"] },
  ] };
  const r = rng(SEED);
  for (let nth = 0; nth < CASES; nth += 1) {
    const dir = join(home, String(nth));
    const opened = open(graph, { env: { ...hostEnv(), serves: { exec: true } }, runDir: join(dir, "run"), model: { provider: "p", modelId: "m" } }, { nowMs: 0, draw: () => 0, files: localFiles(join(dir, "run")) });
    assert.ok("run" in opened, JSON.stringify(opened));
    const { launch: { graph: kept } } = opened.run;
    const [go, other, x] = ["go", "other", "x"].map((step) => String(idIn(kept, step))) as [string, string, string];
    const some = (): Yes => {
      const ids = nth === 0 || r.chance(0.7) ? [go] : [];
      return { ids: [...ids, ...(r.chance(0.5) ? [other] : []), ...(r.chance(0.3) ? [x] : [])], ...(r.chance(0.15) ? {} : { env: NAMES.filter(() => r.chance(0.3)) }) };
    };
    const first: Yes = { ...some(), ids: [go, other, x] };
    // The rest are amendments of the run with the same graph, some with no yes to this check: those change nothing for it.
    const yeses = [first, ...Array.from({ length: r.int(5) }, some)];
    const yes = (one: Yes, isKept?: (id: string) => boolean) => {
      const said = allowedIn(kept, one, isKept);
      assert.ok(said._tag === "Success", JSON.stringify(said));
      return said.success;
    };
    createStore(dir, { harness: "standin", depth: 1, createdAtMs: 0 }, opened.run, yes(first));
    const names = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const store = yield* openStore(dir);
      for (const one of yeses.slice(1)) store.allow(yes(one, (id) => store.variablesFor(id) !== undefined));
      assert.deepEqual(store.variablesFor(x)?.filter((name) => name.startsWith("WEEF_T_")), ["WEEF_T_A"], "a command of an exec step names its own variables");
      return store.variablesFor(go);
    })));
    const toGo = yeses.filter(({ ids }) => ids.includes(go));
    const isAll = toGo.some(({ env }) => env === undefined);
    const got = NAMES.filter((name) => isAll || toGo.some(({ env }) => env?.includes(name)));
    const why = JSON.stringify({ seed: SEED, nth, yeses: toGo.map(({ env }) => env ?? "all") });
    process.env["WEEF_RUN"] = "one";
    const end = await Effect.runPromise(runCheck(dir, { id: "go/check", gate: "go" as Probe["gate"], argv: tells, cwd: join(dir, "work"), timeoutS: 20 }, names, { WEEF_RUN: "one" }));
    delete process.env["WEEF_RUN"];
    assert.deepEqual([end.lastExit, end.stdoutTail.split("\n").filter((line) => line !== "")], [1, got], why);
    const said = /^it ran without (.*?)(?: and \d+ more)?: the yes to this check does not name (?:it|them)$/mu.exec(end.stderrTail)?.[1]?.split(", ") ?? [];
    assert.deepEqual(said.filter((name) => NAMES.includes(name)), NAMES.filter((name) => !got.includes(name)), why);
    if (isAll) assert.equal(end.stderrTail, "", why);
    assert.ok(said.length <= 20, `${why}: ${String(said.length)} names`);
    assert.ok(!end.stderrTail.includes(VALUE), why);
  }
});

/** Passes once it has the variable, and writes down each time whether it had. */
const WANTS = ["/bin/sh", "-c", 'echo "[$WEEF_T_KEY][$WEEF_T_B]" >> ../seen; [ -n "$WEEF_T_KEY" ]'];

test("each door that takes a yes takes the variables of its checks, and the run keeps them from its driver on", async () => {
  const at = box();
  Object.assign(at.env, { WEEF_T_KEY: VALUE, WEEF_T_B: "b" });
  const file = at.graph([{ id: "go", type: "gate", wait: { every_s: 1, timeout_s: 1, until_argv: WANTS } }]);
  const [{ approve }] = (await at.weef("run", file)).out.refused.commands;
  const yes = ["--approve", approve, "--approve-env", "WEEF_T_B,WEEF_T_NOT_SET"];
  const asked = spawnSync(process.execPath, [CLI, "ask", ...yes], { env: at.env, encoding: "utf8", input: JSON.stringify({ action: "run", graph: JSON.parse(readFileSync(file, "utf8")) }) });
  const doors = {
    run: (await at.ok("run", file, ...yes)).run,
    ask: JSON.parse(asked.stdout).run,
    dispatch: (await at.ok("dispatch", file, "--items", '["one"]', ...yes)).rows[0].run,
  };
  for (const [door, run] of Object.entries(doors)) {
    const over = (await at.weef("wait", String(run), "--detail")).out;
    assert.notEqual(over.status, "running", door);
    const dir = join(at.home, "runs", String(run));
    assert.match(readFileSync(join(dir, "seen"), "utf8"), /^(?:\[\]\[b\]\n)+$/u, door);
    assert.match(JSON.stringify(over), /it ran without [^"]*\bWEEF_T_KEY\b/u, `${door}: nobody is told why it failed: ${JSON.stringify(over)}`);
    assert.doesNotMatch(JSON.stringify(over), /WEEF_T_NOT_SET/u, `${door}: it is not set, and nobody kept it back`);
    const kept = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((one) => one.isFile()).map((one) => join(one.parentPath, one.name));
    for (const one of kept) assert.ok(!readFileSync(one, "latin1").includes(VALUE), `${door}: ${one} has the value of a variable that the check was not given`);
  }
});

test("an amendment without a yes leaves a check its variables, one with a yes to all of them widens it, and none narrows it", async () => {
  const at = box();
  Object.assign(at.env, { WEEF_T_KEY: VALUE, WEEF_T_B: "b" });
  const wait = { every_s: 1, timeout_s: 60, until_argv: ["/bin/sh", "-c", `${WANTS[2] ?? ""} && [ -e ../enough ]`] };
  const file = at.graph([{ id: "go", type: "gate", wait }, { id: "end", type: "echo", output: { n: 1 }, after: ["go"] }]);
  const [{ approve }] = (await at.weef("run", file)).out.refused.commands;
  const { run } = await at.ok("run", file, "--approve", approve, "--approve-env", "");
  const seen = join(at.home, "runs", run, "seen");
  const last = (): string => existsSync(seen) ? readFileSync(seen, "utf8").trimEnd().split("\n").at(-1) ?? "" : "";
  const next = async (): Promise<string> => {
    const count = (): number => existsSync(seen) ? readFileSync(seen, "utf8").split("\n").length : 0;
    const from = count();
    await until(count, (now) => now >= from + 2);
    return last();
  };
  assert.equal(await next(), "[][]");
  await at.ok("amend", run, "--patch", '{"nodes": {"end": {"output": {"n": 2}}}}');
  assert.equal(await next(), "[][]", "an amendment that says nothing of the check changed its variables");
  await at.ok("amend", run, "--patch", '{"nodes": {"end": {"output": {"n": 3}}}}', "--approve", approve);
  assert.equal(await next(), `[${VALUE}][b]`);
  await at.ok("amend", run, "--patch", '{"nodes": {"end": {"output": {"n": 4}}}}', "--approve", approve, "--approve-env", "WEEF_T_B");
  assert.equal(await next(), `[${VALUE}][b]`, "a narrow yes took away what somebody had allowed");
  await at.ok("stop", run);
});

test("variables without a yes are refused, and nothing is started", async () => {
  const at = box();
  const file = at.graph([{ id: "go", type: "gate", wait: { every_s: 1, timeout_s: 1, until_argv: WANTS } }]);
  const { code, out } = await at.weef("run", file, "--approve-env", "WEEF_T_B");
  assert.deepEqual([code, at.runs()], [2, []]);
  assert.match(out.refused.error, /there is no --approve/u);
});
