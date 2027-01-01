// What became of the texts of a step: each text is marked, and whether an agent read one is worked out when asked.
import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { StepView } from "@weefco/weef-core";
import type { Adapter, Session } from "./adapter.ts";
import { inRun } from "./places.ts";
import { roundsSeen, type SeenRound } from "./rounds.ts";
import type { Store } from "./store.ts";
/** read: an agent read it; unread: no agent did; unknown: the harness could not say. */
export type Fate = "read" | "unread" | "unknown";
/** `items` are those of a fan-out that are not known to have read it. */
export type TextLine = { readonly text: string; readonly fate: Fate; readonly items?: readonly number[] };
/** The texts of a step that some agent is not known to have read, in words: `fate` says which of the two it is, and `items` those of a fan-out that did not read it. */
export const unreadIn = (lines: readonly TextLine[] = []) => lines.flatMap(({ text, fate, items = [] }) => fate === "read" && items.length === 0 ? [] : [{ text: cut(text), fate, ...(items.length === 0 ? {} : { items }) }]);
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
  const answers = new Map<string, readonly string[] | undefined>();
  /** The messages that this session said to its agent and that had a reply, asked once; nothing when the harness cannot say. */
  const messagesOf = (one: Session): readonly string[] | undefined => {
    const id = JSON.stringify(one);
    if (!answers.has(id)) {
      try { answers.set(id, adapter?.talk?.read?.(one)); } catch { answers.set(id, undefined); }
    }
    return answers.get(id);
  };
  const fateOf = (mark: string, key: string, nth: number): Fate => {
    if (rounds === undefined) return "unknown";
    const evidence: Fate[] = [];
    // A text in a round of the step is read by a reply of that round, or of a later one in the same session: the session has the text.
    const carried = rounds.flatMap((one, at) => base(one.key) === base(key) && carries(one.text, mark) ? [at] : []);
    if (carried.length > 0) {
      const read = carried.some((at) => {
        const one = rounds[at] as SeenRound;
        return one.replied || (one.session !== undefined && rounds.slice(at + 1).some((later) => later.replied && later.session === one.session));
      });
      evidence.push(read ? "read" : "unread");
    }
    for (const { key: of, session, profile } of rounds) {
      if (base(of) !== base(key) || session === undefined || adapter?.talk?.read === undefined) continue;
      const said = messagesOf({ id: session, ...(profile === undefined ? {} : { profile }), ...(store.about.home === undefined ? {} : { home: store.about.home }) });
      if (said === undefined) evidence.push("unknown");
      else if (said.some((message) => carries(message, mark))) evidence.push("read");
    }
    if (evidence.length > 0) return evidence.includes("read") ? "read" : evidence.includes("unknown") ? "unknown" : "unread";
    // No round carries the mark and no session could say: a text that an older weef sent has no mark to look for, so the store only says that it was sent.
    return store.hadKeys(nth).some((one) => base(one) === base(key)) ? "unknown" : "unread";
  };
  return texts.map(({ nth, body }, at) => {
    const fates = keys.map((key) => fateOf(marks[at] as string, key, nth));
    const items = step.items?.flatMap(({ index }, one) => fates[one] === "read" ? [] : [index]) ?? [];
    return { text: body, fate: fates.includes("read") ? "read" : fates.includes("unknown") ? "unknown" : "unread", ...(items.length === 0 ? {} : { items }) };
  });
}
