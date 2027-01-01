// The program of the oracle harness: a seat's script says whether it refuses, waits, holds or replies, and each message it is shown
// and reply it gives is kept in order.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const dir = process.env.ORACLE_DIR ?? "";
const argv = process.argv.slice(2);
const key = argv[0] ?? "";
const at = argv.indexOf("--session");
const earlier = at < 0 ? undefined : argv[at + 1];
const prompt = readFileSync(0, "utf8");
const session = earlier ?? `o-${randomBytes(4).toString("hex")}`;
const say = (line) => { process.stdout.write(`${JSON.stringify(line)}\n`); };
const record = (role, text) => { appendFileSync(join(dir, "messages.jsonl"), `${JSON.stringify({ session, key, role, text, at: Date.now() })}\n`); };
const script = JSON.parse(readFileSync(join(dir, "script.json"), "utf8"));
const step = key.replace(/@\d+$/u, "").replace(/#\d+$/u, "").replace(/^.*#/u, "");
const scripted = script.agents[key] ?? script.agents[step] ?? script.agents["*"] ?? {};
let entry = scripted;
if (Array.isArray(scripted)) {
  const counter = join(dir, `asked-${encodeURIComponent(key)}`);
  const asked = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
  writeFileSync(counter, String(asked + 1));
  entry = scripted[Math.min(asked, scripted.length - 1)] ?? {};
}

say({ type: "session", id: session });
if (entry.refused !== undefined) {
  // A prompt the harness refuses never reaches the agent, so the session holds no message of it.
  say({ type: "end", error: entry.refused });
  process.exit(1);
}
record("user", prompt);
if (entry.holds) setInterval(() => {}, 1 << 30);
else {
  const waits = entry.waitsFor === undefined ? [] : Array.isArray(entry.waitsFor) ? entry.waitsFor : [entry.waitsFor];
  // Its reply broke off: there is no turn for what there was of it, which only its books have.
  if (entry.breaks !== undefined) { record("assistant", "o"); say({ type: "end", error: entry.breaks, broke: true }); process.exit(1); }
  for (const name of waits.length === 0 ? [undefined] : waits) {
    if (name !== undefined) while (!existsSync(join(dir, `${name}.go`))) await sleep(20);
    // One that is `silent` has a turn without a word of the model for a request that failed.
    say({ type: "reply", text: entry.silent === true ? "" : "ok", ...(entry.tool === true ? { tool: true } : {}) });
    if (entry.silent !== true) record("assistant", "ok");
  }
  if (entry.error !== undefined) { say({ type: "end", error: entry.error }); process.exit(1); }
  say({ type: "end" });
}
