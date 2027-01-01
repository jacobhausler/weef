import { execFile } from "node:child_process";
import { Unreached, type Session, type Talk } from "@weefco/weef";
import { hermesBin, homeOf, homeOr } from "./homes.ts";

/** The gateway is not there, does not answer or says no. `reason` is its own word for its no. */
class No extends Unreached {
  readonly reason: string | undefined;
  constructor(message: string, reason?: string) {
    super(message);
    this.reason = reason;
  }
}

/** How long one connection may take, from its ticket to its end. */
const LIMIT_MS = 30_000;

/** How long ending what sessions left may take: a slow gateway slows no step or command past the host's own limit. */
const LEFT_MS = 9_000;

const placeOf = ({ home, profile }: Session): string => homeOf(homeOr(home), profile);

/** Gives a session a prompt, which it takes up at once, or after what it is at. Two with the same `id` are one prompt; a
 *  session in the middle of a turn gets nothing and is `busy`, unless the prompt may `queue`. */
export const prompt: Talk["prompt"] = (to, message, queue) => {
  const { id } = to;
  return connected(placeOf(to), async (call) => {
    const { session_id, running } = await call("session.resume", { session_id: id, omit_messages: true });
    if (running === true && !queue) return "busy";
    const said = message();
    if (said === undefined) return "taken";
    try {
      await call("prompt.submit", { session_id, text: said.text, input_id: said.id, queued: true });
    } catch (cause) {
      // It has one of this id already, in other words.
      if (!(cause instanceof No) || cause.reason !== "admission_conflict") throw cause;
    }
    return "taken";
  });
};

/** Ends what these sessions left running in the background, over one connection for each home, the homes side by side;
 *  one answer for each. A session is resumed first, since Hermes lets a session go when its client ends; every listed row
 *  is killed, as its scope, while `mayEnd` allows it. */
export const endLeft: NonNullable<Talk["endLeft"]> = async (sessions, mayEnd) => {
  const places = new Map<string, Session[]>();
  for (const one of sessions) places.set(placeOf(one), [...(places.get(placeOf(one)) ?? []), one]);
  const all = await Promise.all([...places].map(async ([place, mine]) => {
    const answers: { readonly session: string; readonly why?: string }[] = [];
    try {
      await connected(place, async (call) => {
        for (const { id } of mine) {
          try {
            const { session_id } = await call("session.resume", { session_id: id, omit_messages: true });
            const rows = (await call("process.list", { session_id }))["processes"];
            if (!Array.isArray(rows)) throw new Error("the gateway gave no list of processes");
            const notes: string[] = [];
            for (const row of rows.filter((one): one is Fields => one !== null && typeof one === "object")) {
              if (!mayEnd(id)) break;
              const processId = String(row["session_id"] ?? "");
              const { status, error, scope_stop_failed: scope } = await call("process.kill", { session_id, process_id: processId });
              if (status === "killed" || (status === "already_exited" && !scope)) continue;
              notes.push(`${processId}: ${typeof error === "string" && error !== "" ? error : String(status ?? "no status")}${typeof scope === "string" && scope !== "" ? ` (scope ${scope} did not stop)` : ""}`);
            }
            answers.push(notes.length === 0 ? { session: id } : { session: id, why: `could not end ${String(notes.length)} of its processes (${notes.join("; ")})` });
          } catch (cause) { answers.push({ session: id, why: cause instanceof Error && cause.message !== "" ? cause.message : String(cause) }); }
        }
      }, LEFT_MS);
    } catch (cause) {
      const why = cause instanceof Error && cause.message !== "" ? cause.message : String(cause);
      for (const { id } of mine) if (!answers.some(({ session }) => session === id)) answers.push({ session: id, why });
    }
    return answers;
  }));
  return all.flat();
};

/** Hands a text to the turn a session is in the middle of, which reads it after the tool call it is at. */
export const steer: Talk["steer"] = (to, text) => {
  const { id } = to;
  return connected(placeOf(to), async (call) => {
    const { session_id, running, execution_generation } = await call("session.resume", { session_id: id, omit_messages: true });
    if (running !== true) throw new No("its session is in no turn");
    const { status } = await call("session.steer", { session_id, text, execution_generation });
    if (status !== "queued") throw new No(`its session did not take it: ${String(status)}`);
  });
};

type Fields = Readonly<Record<string, unknown>>;
type Call = (method: string, params: Fields) => Promise<Fields>;
type Answer = { readonly id?: unknown; readonly result?: Fields; readonly error?: { readonly message?: string; readonly data?: Fields } };

async function connected<T>(home: string, use: (call: Call) => Promise<T>, limitMs = LIMIT_MS): Promise<T> {
  const end = Date.now() + limitMs;
  const { url, protocol, protocols } = await attached(home, limitMs);
  const socket = new WebSocket(url, [...protocols]);
  const asked = new Map<unknown, (answer: Answer) => void>();
  let timer: NodeJS.Timeout | undefined;
  const lost = new Promise<never>((_, no) => {
    timer = setTimeout(() => { no(new No(`the gateway did not answer in ${String(limitMs / 1000)} s`)); }, Math.max(0, end - Date.now()));
    socket.addEventListener("close", ({ code }) => { no(new No(`the gateway hung up (${String(code)})`)); });
  });
  // It may be lost when nobody waits for it any more.
  lost.catch(() => {});
  const open = new Promise<void>((yes) => { socket.addEventListener("open", () => { yes(); }); });
  socket.addEventListener("error", () => {});
  socket.addEventListener("message", ({ data }) => {
    const answer = JSON.parse(String(data)) as Answer;
    asked.get(answer.id)?.(answer);
  });
  const call: Call = async (method, params) => {
    const id = asked.size + 1;
    const answered = new Promise<Answer>((yes) => { asked.set(id, yes); });
    socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    const { result, error } = await Promise.race([answered, lost]);
    if (error === undefined) return result ?? {};
    const reason = String(error.data?.["reason"] ?? error.message ?? "no reason given");
    throw new No(`the gateway refused ${method}: ${reason}`, reason);
  };
  try {
    await Promise.race([open, lost]);
    if (socket.protocol !== protocol) throw new No("the gateway speaks another protocol");
    return await use(call);
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}

type Attached = { readonly url: string; readonly protocol: string; readonly protocols: readonly string[] };

/** Where the gateway of a home is, with a ticket. What this prints is a credential, so no error repeats it. */
function attached(home: string, limitMs = LIMIT_MS): Promise<Attached> {
  return new Promise((yes, no) => {
    execFile(hermesBin(), ["gateway", "attach", "--json"], { env: { ...process.env, HERMES_HOME: home }, timeout: limitMs }, (failed, stdout) => {
      let said: Partial<Attached> & { readonly message?: string };
      try {
        said = JSON.parse(stdout) as typeof said;
      } catch {
        return no(new No(`hermes gateway attach gave no answer${failed === null ? "" : ` (${String(failed.code ?? failed.signal)})`}`));
      }
      const { url, protocol, protocols, message = "no gateway to attach to" } = said;
      if (url === undefined || protocol === undefined || protocols === undefined) return no(new No(message.split("\n", 1)[0] as string));
      return yes({ url, protocol, protocols });
    });
  });
}
