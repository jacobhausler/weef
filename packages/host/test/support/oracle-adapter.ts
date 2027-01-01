// The stand-in conversation of a test's oracle: every message an agent is shown and every reply it gives are kept in order, and `read`
// answers from that order, not from any state the host keeps.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Unreached, linesOf, type Adapter, type Heard, type Turn } from "../../src/adapter.ts";

const home = (): string => join(process.env["WEEF_HOME"] ?? "", "oracle");
const record = (line: object, file = "messages.jsonl"): void => {
  mkdirSync(home(), { recursive: true });
  appendFileSync(join(home(), file), `${JSON.stringify(line)}\n`);
};
const carries = (text: string, mark: string): boolean =>
  text.split("\n").some((line) => line.startsWith(`${mark} `) || line === mark || line.startsWith(`- ${mark} `));

export default {
  name: "oracle",
  keepsMaxTurns: false,
  session: { env: "ORACLE_SESSION" },
  refuse: () => undefined,
  start: ({ agent, session, args }) => ({
    argv: [process.execPath, join(import.meta.dirname, "oracle.mjs"), agent.key, ...(session === undefined ? [] : ["--session", session]), ...args],
    env: { ORACLE_DIR: home() },
  }),
  hear: ({ stdout }): Heard => {
    const lines = linesOf(stdout);
    const session = lines.find(({ type }) => type === "session")?.["id"];
    const end = lines.find(({ type }) => type === "end");
    const failed = typeof end?.["error"] === "string";
    const turns: Turn[] = lines.flatMap((line): Turn[] => line["type"] === "reply"
      ? [{ role: "assistant", parts: line["tool"] === true ? [{ kind: "toolCall" }] : [{ kind: "text", text: String(line["text"] ?? "ok") }], answered: !failed, inputTokens: 0 }] : []);
    return {
      turns, ...(typeof session === "string" ? { session } : {}),
      ...(end === undefined ? {} : { end: failed ? { kind: "model-error" as const, detail: String(end["error"]) } : "complete" as const }),
    };
  },
  talk: {
    callOf: (action, run, args) => `ask ${JSON.stringify({ action, run, ...args })}`,
    prompt: async (to, message) => {
      const said = message();
      if (said !== undefined) record({ session: to.id, role: "user", text: said.text, at: Date.now() });
      return "taken";
    },
    steer: async (to, text) => {
      if (existsSync(join(home(), "deaf"))) throw new Unreached("it does not listen");
      record({ session: to.id, role: "user", text, at: Date.now() });
    },
    read: (to, marks) => {
      record({ session: to.id, marks }, "reads.jsonl");
      const file = join(home(), "messages.jsonl");
      if (!existsSync(file)) return undefined;
      const rows = readFileSync(file, "utf8").trim().split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { session: string; role: string; text: string })
        .filter((row) => row.session === to.id);
      return marks.map((mark) => rows.some((row, at) => row.role === "user" && carries(row.text, mark) && rows.slice(at + 1).some((later) => later.role === "assistant")));
    },
  },
} satisfies Adapter;
