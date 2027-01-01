// What weef ended of its own will: a round folder carries a `left` file until the harness has ended what its session left outside
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type { Adapter } from "./adapter.ts";
import { inRun } from "./places.ts";
import { leftIn, roundLives } from "./rounds.ts";

const LIMIT = "10 seconds";
export const STILL = "still being ended";

/** Gives every file that is still empty its reason: whoever was to end it leaves now. */
export function unanswered(dir: string): void {
  const root = inRun(dir).rounds;
  for (const name of existsSync(root) ? readdirSync(root) : []) {
    const file = join(root, name, "left");
    if (existsSync(file) && readFileSync(file, "utf8") === "") writeFileSync(file, `the harness did not answer in ${LIMIT}`);
  }
}

/** The steps whose rounds carry `left`, and why they are not ended yet, or `still being ended` while the file is empty. */
export function leftNotes(dir: string): readonly { readonly step: string; readonly why: string }[] {
  const root = inRun(dir).rounds;
  const steps = new Map<string, string>();
  for (const name of existsSync(root) ? readdirSync(root) : []) {
    const file = join(root, name, "left");
    if (!existsSync(file)) continue;
    // The driver may take it away in this moment.
    let why: string;
    try { why = readFileSync(file, "utf8").trim() || STILL; } catch { continue; }
    const step = decodeURIComponent(name).replace(/#.*$/u, "");
    if (!steps.has(step) || steps.get(step) === STILL) steps.set(step, why);
  }
  return [...steps].map(([step, why]) => ({ step, why }));
}

/** Ends what the sessions of the rounds that carry `left` left running, in one call of the adapter under the host's
 *  limit. Each file goes when its session is ended and holds the reason when not. */
export async function sweep(dir: string, adapter: Adapter, home: string | undefined): Promise<void> {
  const call = adapter.talk?.endLeft;
  if (call === undefined) return;
  const root = inRun(dir).rounds;
  // One that carries the file and lives is about to be ended, and could start something behind the pass until then.
  const isEnding = (): boolean => readdirSync(root).some((name) => existsSync(join(root, name, "left")) && roundLives(join(root, name)));
  while (isEnding()) await new Promise((done) => { setTimeout(done, 50); });
  const rounds = leftIn(root, adapter, home);
  for (const one of rounds) if (one.session === undefined) rmSync(one.file, { force: true });
  const sessions = [...new Map(rounds.flatMap((one) => one.session === undefined ? [] : [[one.session.id, one.session] as const])).values()];
  if (sessions.length === 0) return;
  const attempt = Effect.tryPromise({ try: () => call(sessions, (id) => rounds.some((one) => one.session?.id === id && existsSync(one.file))), catch: (cause) => cause instanceof Error ? cause : new Error(String(cause)) });
  const done = await Effect.runPromise(Effect.timeoutOption(Effect.result(attempt), LIMIT));
  const answers = done._tag === "Some" && Result.isSuccess(done.value) ? new Map(done.value.success.map((one) => [one.session, one.why] as const)) : undefined;
  const failure = done._tag === "None" ? `the harness did not answer in ${LIMIT}` : done._tag === "Some" && Result.isFailure(done.value) ? done.value.failure.message : "the harness gave no answer";
  for (const { file, session } of rounds) {
    if (session === undefined || !existsSync(file)) continue;
    const why = answers?.has(session.id) ? answers.get(session.id) : failure;
    if (why === undefined) rmSync(file, { force: true }); else writeFileSync(file, why);
  }
}
