// What became of the texts of a step: each text is marked, and whether an agent read one is worked out when asked.
import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { StepView } from "@weefco/weef-core";
import type { Adapter, Session } from "./adapter.ts";
import { inRun } from "./places.ts";
import { roundsSeen, type SeenRound } from "./rounds.ts";
import { MARKED, type Store } from "./store.ts";
/** read: an agent read it; unread: no agent did; unknown: the harness could not say. */
export type Fate = "read" | "unread" | "unknown";
/** `items` are those of a fan-out that did not read it; `fate` is theirs when there are any. */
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
/** A step's texts with their fate: read when an agent of the step read it; for a fan-out, the fate of the items that did not, unknown when any of them is. */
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
  const canRead = adapter?.talk?.read !== undefined;
  const fateOf = (mark: string, key: string, nth: number): Fate => {
    if (rounds === undefined) return "unknown";
    const mine = rounds.flatMap((one, at) => base(one.key) === base(key) ? [{ one, at }] : []);
    // A text in a round of the step is read by a reply of that round, or of a later round in the same session once the harness
    // answered the round that carried the text itself: only then does that session hold the text for the rounds after it.
    const carried = mine.filter(({ one }) => carries(one.text, mark));
    if (carried.some(({ one, at }) => one.replied || (one.spoke && one.session !== undefined && rounds.slice(at + 1).some((later) => later.replied && later.session === one.session)))) return "read";
    // What the sessions said and that had a reply; the host looks for the marks there, by the one rule where a mark stands.
    const said: (readonly string[] | undefined)[] = [];
    if (canRead) {
      const sessions = new Map<string, Session>();
      for (const { one } of mine) {
        if (one.session === undefined) continue;
        const to: Session = { id: one.session, ...(one.profile === undefined ? {} : { profile: one.profile }), ...(store.about.home === undefined ? {} : { home: store.about.home }) };
        sessions.set(JSON.stringify(to), to);
      }
      for (const to of sessions.values()) {
        const messages = messagesOf(to);
        if (messages !== undefined && messages.some((message) => carries(message, mark))) return "read";
        said.push(messages);
      }
    }
    // The store says how each agent got the text: the id of the prompt that carried its mark, `MARKED` for a hand-over to a session
    // while its agent was at work, or what a build that put no mark wrote.
    const rows = store.hadRows(nth).filter((row) => base(row.key) === base(key));
    const carrying = new Set(carried.map(({ one }) => one.id));
    if (rows.some((row) => row.prompt !== MARKED && !carrying.has(row.prompt))) return "unknown";
    const live = rows.some((row) => row.prompt === MARKED);
    const first = carried[0];
    if (first === undefined && !live) return "unread";
    // It went out with its mark and no reply is known to have come after it.
    if (canRead) return said.every((messages) => messages !== undefined) ? "unread" : "unknown";
    // Without books only the rounds can say: no reply in them from the one that carried it on is none at all.
    return live || mine.some(({ one, at }) => one.replied && at > (first?.at ?? 0)) ? "unknown" : "unread";
  };
  return texts.map(({ nth, body }, at) => {
    const fates = keys.map((key) => fateOf(marks[at] as string, key, nth));
    const missed = fates.filter((fate) => fate !== "read");
    const items = step.items?.flatMap(({ index }, one) => fates[one] === "read" ? [] : [index]) ?? [];
    const fate: Fate = missed.length === 0 ? "read" : missed.includes("unknown") ? "unknown" : "unread";
    return { text: body, fate, ...(items.length === 0 ? {} : { items }) };
  });
}
