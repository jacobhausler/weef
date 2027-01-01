// The talker as a harness that ends what a session left running in the background: one JSON line in its home for each
// process, which `endLeft` kills unless `refuse-left` is there. LEFT_HANG and LEFT_MS hold or slow it for a test.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Adapter, Session } from "../../src/adapter.ts";
import { look } from "../../src/processes.ts";
import talker from "./talker-adapter.ts";

type Background = { readonly session: string; readonly command: string; readonly process: string; readonly pid: number };
const alive = (pid: number): boolean => look().startOf(pid) !== undefined;
const leftOf = (to: Session): readonly Background[] => {
  const file = join(to.home ?? "", "background.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Background)
    .filter((row) => row.session === to.id && alive(row.pid));
};
const slowed = async (): Promise<void> => {
  if (process.env["LEFT_HANG"] === "1") await new Promise<never>(() => {});
  const ms = Number(process.env["LEFT_MS"] ?? "0");
  if (ms > 0) await new Promise((done) => setTimeout(done, ms));
};

export default {
  ...talker,
  name: "left",
  talk: {
    ...talker.talk,
    endLeft: async (sessions, mayEnd) => {
      await slowed();
      return sessions.map((to) => {
        if (existsSync(join(to.home ?? "", "refuse-left"))) return { session: to.id, why: "the harness refused to end it" };
        const failed: string[] = [];
        for (const row of mayEnd(to.id) ? leftOf(to) : []) {
          try { process.kill(-row.pid, "SIGKILL"); } catch {
            try { process.kill(row.pid, "SIGKILL"); } catch { failed.push(row.process); }
          }
        }
        return failed.length === 0 ? { session: to.id } : { session: to.id, why: `could not end ${failed.join(", ")}` };
      });
    },
  },
} satisfies Adapter;
