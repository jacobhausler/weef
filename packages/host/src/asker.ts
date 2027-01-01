// Who asks: an agent, a command or a check of a run, or somebody else. The doors that are closed to an agent, and what a run keeps of the one
// that started it, all go by this.
import { realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import * as Effect from "effect/Effect";
import { sessionsAround } from "./harnesses.ts";
import { inRun, runDirOf, runsRoot } from "./places.ts";
import { agentIn } from "./rounds.ts";
import { seatOf } from "./seats.ts";

/** What a process of a run finds of it: the run's id, which tells a run it starts that it is nested, and for an agent the seat
 *  that it may lend. */
export const RUN_ENV = "WEEF_RUN";
export const SEAT_ENV = "WEEF_SEAT";

type Asker = { readonly run: string; readonly seat?: string };

/** The run of this weef home that a folder is in. */
const runAt = (folder: string): string | undefined => {
  try {
    return relative(realpathSync(runsRoot()), realpathSync(folder)).split(sep)[0];
  } catch {
    return undefined;
  }
};

/** The run that this process works for, and the seat of the agent when it is one. Nothing for anybody else. A harness may start the commands
 *  of an agent where they find none of our variables, and then the session around them says it: it is that of an agent while the program of
 *  that agent runs, since a person can go on in the session afterwards. */
export const whoAsks: Effect.Effect<Asker | undefined> = Effect.gen(function* () {
  const [named, seat] = [process.env[RUN_ENV], process.env[SEAT_ENV]];
  if (named) return { run: named, ...(seat ? { seat } : {}) };
  const around = yield* sessionsAround;
  if (around === undefined) return undefined;
  const { adapter, sessions } = around;
  const ids = sessions.map(({ id }) => id);
  for (const run of new Set(sessions.flatMap(({ folder }) => runAt(folder) ?? []))) {
    const dir = runDirOf(run);
    const key = dir === undefined ? undefined : agentIn(inRun(dir).rounds, adapter, ids);
    if (dir !== undefined && key !== undefined) return { run, seat: seatOf(dir, key) };
  }
  return undefined;
});
