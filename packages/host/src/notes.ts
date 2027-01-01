// What became of the texts of a step: each text is marked, and whether an agent read one is worked out when asked.
import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { StepView } from "@weefco/weef-core";
import type { Adapter, Session } from "./adapter.ts";
import { inRun } from "./places.ts";
import { roundsSeen, type SeenRound } from "./rounds.ts";
import type { Store } from "./store.ts";
type Fate = "read" | "unread" | "unknown";
/** `items` are those of a fan-out that are not known to have read it. */
export type TextLine = { readonly text: string; readonly fate: Fate; readonly items?: readonly number[] };
/** The texts that some agent of the step is not known to have read. */
export const unreadIn = (lines: readonly TextLine[] = []) => lines.flatMap(({ text, fate, items = [] }) => fate === "read" && items.length === 0 ? [] : [{ text: cut(text), ...(items.length === 0 ? {} : { items }) }]);
/** The first `most` characters of `text`, by Unicode code point, and `…` when it goes on. */
export const cut = (text: string, most = 200): string => {
  const all = Array.from(text);
  return all.length > most ? `${all.slice(0, most).join("")}…` : text;
};
/** The mark in front of a kept text: its number and a short digest of the run, the number and the text, so a mark that is copied from another run is not taken for one of this run. */
export const noteOf = (nth: number, text: string, run: string): string =>
  `[note ${String(nth)} ${createHash("sha256").update(`${run}\n${String(nth)}\n${text}`).digest("hex").slice(0, 6)}]`;
/** Whether a line carries this full mark at its start, where the host puts it: `[note N tag] …`, also after the list dash of a prompt. */
const carries = (text: string, mark: string): boolean => text.split("\n").some((line) => line.startsWith(`${mark} `) || line === mark || line.startsWith(`- ${mark} `));
const base = (key: string): string => key.replace(/@\d+$/u, "");
/** A step's texts with their fate: read when any agent of the step read it, unknown when any could not say, else unread. */
export function textFates(store: Store, adapter: Adapter | undefined, dir: string, step: StepView): readonly TextLine[] {
  const texts = store.textsOf(step.id);
  if (texts.length === 0) return [];
  const marks = texts.map(({ nth, body }) => noteOf(nth, body, basename(dir)));
  const keys = step.items === undefined ? [step.key ?? ""] : step.items.map(({ key }) => key);
  let rounds: readonly SeenRound[] | undefined;
  try { rounds = adapter === undefined ? undefined : roundsSeen(inRun(dir).rounds, adapter, (key) => keys.some((one) => base(one) === base(key))); } catch { rounds = undefined; }
  const answers = new Map<string, readonly boolean[] | undefined>();
  const fateOf = (mark: string, key: string): Fate => {
    if (rounds === undefined) return "unknown";
    const evidence: Fate[] = [];
    const carried = rounds.filter((one) => base(one.key) === base(key) && carries(one.text, mark));
    if (carried.length > 0) evidence.push(carried.some((one) => one.replied) ? "read" : "unread");
    for (const { key: of, session, profile } of rounds) {
      if (base(of) !== base(key) || session === undefined || adapter?.talk === undefined) continue;
      const one: Session = { id: session, ...(profile === undefined ? {} : { profile }), ...(store.about.home === undefined ? {} : { home: store.about.home }) };
      const id = JSON.stringify(one);
      if (!answers.has(id)) answers.set(id, adapter?.talk?.read?.(one, marks));
      const said = answers.get(id);
      evidence.push(said === undefined ? "unknown" : said[marks.indexOf(mark)] === true ? "read" : "unread");
    }
    return evidence.includes("read") ? "read" : evidence.includes("unknown") ? "unknown" : "unread";
  };
  return texts.map(({ body }, at) => {
    const fates = keys.map((key) => fateOf(marks[at] as string, key));
    const items = step.items?.flatMap(({ index }, one) => fates[one] === "read" ? [] : [index]) ?? [];
    return { text: body, fate: fates.includes("read") ? "read" : fates.includes("unknown") ? "unknown" : "unread", ...(items.length === 0 ? {} : { items }) };
  });
}
