// Law: whoever asks from a session, without any variable of ours, is an agent of a run exactly while that session, or one whose work it does, is
// that of an agent at work in a run of this weef home. Every door then does as it does for a process that has WEEF_RUN and WEEF_SEAT, and
// for anybody else as it does for a person without a session.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Placed } from "../src/adapter.ts";
import { agent, box, driversOf, lives, until } from "./support/box.ts";

const AT_ONCE = 8;
const holds = { says: { ok: true }, holds: true };

/** All of it, so many at a time. */
async function each<T>(all: readonly T[], does: (one: T) => Promise<void>): Promise<void> {
  const left = [...all];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => { for (let one = left.shift(); one !== undefined; one = left.shift()) await does(one); }));
}

test("a session is an agent exactly while it is that of an agent at work, or does the work of one", { timeout: 240_000 }, async (t) => {
  const untilMs = Date.now() + 3_600_000;
  const script = { "ends#0": { says: { ok: true } }, "limited#0": { refused: "at its limit", untilMs }, "*": holds };
  const at = box({ ...script, "taken#0": { refused: "error code: 503 - busy" } });
  const other = box({ "*": holds });
  t.after(() => each([at, other].flatMap((from) => from.runs().map((run) => ({ from, run }))), async ({ from, run }) => { await from.weef("stop", run); }));
  const called = (from: ReturnType<typeof box>, run: string, ...keys: readonly string[]) => until(from.calls, (all) => {
    const mine = all.flatMap((one) => one.run === run ? [one.key] : []);
    return keys.every((key) => mine.filter((one) => one === key).length >= keys.filter((one) => one === key).length);
  });
  const steps = (run: string, is: (of: any) => boolean) => until(() => at.ok("status", run), (said) => is(said.steps));
  const killed = async (pid: number, whole = false): Promise<void> => { process.kill(whole ? -pid : pid, "SIGKILL"); await until(() => lives(pid), (still) => !still); };

  const top = await at.start([agent("top")]);
  await called(at, top, "top#0");
  const seatOf = (run: string, key: string): string => `${join(at.home, "runs", run)} ${key}`;
  const own = String((await at.weefAs({ WEEF_RUN: top, WEEF_SEAT: seatOf(top, "top#0") }, "run", at.graph([
    agent("works"), agent("ends"), agent("cut"), agent("fan", { goal: undefined, fanout: { goal: "Do {item}.", items: ["p", "q"] } }),
    agent("limited", { timeout: 7200, retry: { transient: 1, bounded: 0 } }), agent("taken", { retry: { transient: 1, bounded: 0 } }),
  ], { concurrency: 16 }))).out.run);
  await called(at, own, "works#0", "ends#0", "cut#0", "fan#0", "fan#1", "taken#0");
  at.file("script.json", { ...script, "taken#0": holds });
  await called(at, own, "taken#0", "taken#0");
  await steps(own, ({ ends, limited }) => ends.state === "done" && limited.retryAtMs === untilMs);
  await at.ok("kill", own, "cut");
  const again = await at.start([agent("again")]);
  await called(at, again, "again#0");
  await at.ok("kill", again, "again");
  await at.weef("wait", again);
  await at.ok("retry", again);
  await called(at, again, "again#0@1");
  const stopped = await at.start([agent("stopped")]);
  await called(at, stopped, "stopped#0");
  await at.ok("stop", stopped);
  // One that lost its driver and works on, and one that was lost with it.
  const [alone, lost] = [await at.start([agent("alone")]), await at.start([agent("lost")])];
  for (const [run, key] of [[alone, "alone#0"], [lost, "lost#0"]] as const) { await called(at, run, key); for (const pid of driversOf(run)) await killed(pid); }
  const rounds = join(at.home, "runs", lost, "rounds");
  for (const round of readdirSync(rounds)) await killed(Number(readFileSync(join(rounds, round, "pid"), "utf8")), true);
  const elsewhere = await other.start([agent("elsewhere")]);
  await called(other, elsewhere, "elsewhere#0");

  const calls = [...at.calls(), ...other.calls()].map((call, nth, all) => ({ ...call, isLast: !all.slice(nth + 1).some(({ run, key }) => run === call.run && key === call.key) }));
  assert.deepEqual([...new Set(calls.map(({ key }) => key))].sort(), ["again#0", "again#0@1", "alone#0", "cut#0", "elsewhere#0", "ends#0", "fan#0", "fan#1", "limited#0", "lost#0", "stopped#0", "taken#0", "top#0", "works#0"]);
  const atWork = new Set(["top#0", "works#0", "fan#0", "fan#1", "taken#0", "again#0@1", "alone#0"]);
  const books: Record<string, readonly Placed[]> = {};
  const link = join(other.home, "link");
  symlinkSync(at.home, link);
  const copy = join(other.home, "runs", own, "run", "work", "works");
  mkdirSync(copy, { recursive: true });
  const askers = calls.flatMap(({ key, run, session, cwd: folder, isLast }) => {
    const isAtWork = isLast && atWork.has(key);
    const is = (who: string, sessions: readonly Placed[], isAgent: boolean) => {
      const { id } = sessions[0] ?? assert.fail();
      books[id] = sessions;
      return { who: `${who} ${key}${isLast ? "" : ", which has another one now"}`, session: id, run, key, isAgent };
    };
    return [
      is("the session of", [{ id: session, folder }], isAtWork),
      is("one that works elsewhere for the session of", [{ id: `sub-${session}`, folder: at.home }, { id: session, folder }], isAtWork),
      is("a person in the folder of", [{ id: `near-${session}`, folder }], false),
      ...(key !== "works#0" ? [] : [
        is("by another path, the session of", [{ id: `linked-${session}`, folder: folder.replace(at.home, link) }, { id: session, folder: "" }], true),
        is("in a copy of the run, the session of", [{ id: `copied-${session}`, folder: copy }, { id: session, folder: copy }], false),
      ]),
    ];
  });
  at.file("script.json.sessions", books);
  askers.push({ who: "a session that its harness does not know", session: "unknown", run: own, key: "works#0", isAgent: false });

  const plain = at.file("plain.json", { name: "plain", nodes: [{ id: "e", type: "echo", output: 1 }] });
  const doors = ({ run }: { readonly run: string }) => [
    // Whoever touches one without a driver has it driven again, and a lost agent goes on.
    ...([alone, lost].includes(run) ? [] : [{ words: ["release", run, "nothing", "yes"], type: "own_run" }, { words: ["kill", run, "nothing"], type: "own_run" }]),
    ...(run === own ? [{ words: ["release", top, "nothing", "yes"], type: "own_run" }] : []),
    { words: ["steer", own, "nothing", "hello"], type: "steer_by_agent" }, { words: ["save", "plain", plain], type: "lane_shelf_write" },
  ] as const;
  const asPerson = new Map<string, unknown>();
  await each([...new Map(askers.flatMap(doors).map(({ words }) => [words.join(" "), words])).entries()], async ([said, words]) => {
    const { code, out } = await at.weef(...words);
    asPerson.set(said, { code, refused: out.refused });
  });
  assert.deepEqual(asPerson.get(`save plain ${plain}`), { code: 0, refused: undefined });
  await each(askers.flatMap((asker) => doors(asker).map((door) => ({ ...asker, ...door }))), async ({ who, session, isAgent, words, type }) => {
    const { code, out } = await at.weefAs({ STANDIN_SESSION: session }, ...words);
    if (isAgent) assert.equal(out.refused?.errorType, type, `${who}: weef ${words.join(" ")}: ${JSON.stringify(out)}`);
    else assert.deepEqual({ code, refused: out.refused }, asPerson.get(words.join(" ")), `${who}: weef ${words.join(" ")}`);
  });
  const keptOf = async (run: string) => { const { about: { depth, parent, lender } } = await at.ok("status", run, "--detail"); return { depth, parent, lender }; };
  assert.deepEqual(await keptOf(own), { depth: 2, parent: top, lender: seatOf(top, "top#0") });
  await each(askers, async ({ who, session, run, key, isAgent }) => {
    const { out } = await at.weefAs({ STANDIN_SESSION: session }, "run", plain);
    assert.deepEqual(await keptOf(String(out.run)), isAgent ? { depth: run === own ? 3 : 2, parent: run, lender: seatOf(run, key) } : { depth: 1, parent: undefined, lender: undefined }, who);
  });
});

test("a config that cannot be read stops no save from a session", async () => {
  const at = box();
  const plain = at.file("plain.json", { name: "plain", nodes: [{ id: "e", type: "echo", output: 1 }] });
  writeFileSync(join(at.home, "config.json"), "{");
  assert.equal((await at.weefAs({ STANDIN_SESSION: "s", HERMES_SESSION_ID: "s", HERMES_HOME: at.home }, "save", "plain", plain, "--owner", "standin:s")).code, 0);
});

test("a round, a store or an adapter that cannot be read stops nobody, and an agent is still known", async (t) => {
  const at = box({ "over#0": { says: { ok: true } }, "*": holds });
  const config = JSON.parse(readFileSync(join(at.home, "config.json"), "utf8")) as { readonly harnesses: object };
  at.file("config.json", { ...config, on: "standin", harnesses: { gone: { module: join(at.home, "gone.ts") }, ...config.harnesses } });
  const plain = at.file("plain.json", { name: "plain", nodes: [{ id: "e", type: "echo", output: 1 }] });
  const run = await at.start([agent("over"), agent("broken"), agent("lacking"), agent("works")]);
  const calls = await until(at.calls, (all) => all.length === 4);
  t.after(() => { for (const { pid } of at.calls()) if (lives(pid)) process.kill(pid, "SIGKILL"); });
  await until(() => at.ok("status", run), ({ steps }) => steps.over.state === "done");
  for (const pid of driversOf(run)) { process.kill(pid, "SIGKILL"); await until(() => lives(pid), (still) => !still); }
  const promptOf = (key: string): string => join(at.home, "runs", run, "rounds", readdirSync(join(at.home, "runs", run, "rounds")).find((name) => name.startsWith(encodeURIComponent(key))) ?? assert.fail(), "prompt.json");
  for (const key of ["over#0", "broken#0"]) writeFileSync(promptOf(key), "{");
  rmSync(promptOf("lacking#0"));
  writeFileSync(join(at.home, "runs", run, "run.sqlite"), "no store");
  at.file("script.json.sessions", Object.fromEntries(calls.map(({ key, session, cwd }) => [key, [{ id: session, folder: cwd }]])));
  for (const key of ["over#0", "broken#0", "lacking#0"]) assert.deepEqual(await at.weefAs({ STANDIN_SESSION: key }, "save", "plain", plain).then(({ code, stderr }) => ({ code, stderr })), { code: 0, stderr: "" }, key);
  for (const [words, type] of [[["save", "plain", plain], "lane_shelf_write"], [["release", run, "nothing", "yes"], "own_run"]] as const) {
    assert.equal((await at.weefAs({ STANDIN_SESSION: "works#0" }, ...words)).out.refused.errorType, type);
  }
});
