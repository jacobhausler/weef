// The harness that ends what a session left, with a line in `ends.jsonl` for each call it gets: the sessions of it.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { Adapter } from "../../src/adapter.ts";
import left from "./left-adapter.ts";

export default {
  ...left,
  name: "left",
  talk: {
    ...left.talk,
    endLeft: async (sessions, mayEnd) => {
      appendFileSync(join(sessions[0]?.home ?? "", "ends.jsonl"), `${JSON.stringify({ sessions: sessions.map((one) => one.id) })}\n`);
      return await left.talk.endLeft(sessions, mayEnd);
    },
  },
} satisfies Adapter;
