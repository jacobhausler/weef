// What became of the texts of a step: each text is marked, and whether an agent read one is worked out when asked.
import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { StepView } from "@weefco/weef-core";
import type { Adapter, Session, Talk } from "./adapter.ts";
import { inRun } from "./places.ts";
import { roundsSeen, type SeenRound } from "./rounds.ts";
import { LIVE, MARKED, type Store } from "./store.ts";
/** read: an agent read it; unread: no agent did; unknown: the harness could not say. */
export type Fate = "read" | "unread" | "unknown";
/** `items` are those of a fan-out that did not read it; `fate` is theirs when there are any. */
export type TextLine = { readonly text: string; readonly fate: Fate; readonly items?: readonly number[] };
/** The texts of a step that some agent is not known to have read, in words: `fate` says which of the two it is, and `items` those of a fan-out that did not read it. */
export const unreadIn = (lines: readonly TextLine[] = []) => lines.flatMap(({ text, fate, items = [] }) => fate === "read" ? [] : [{ text: cut(text), fate, ...(items.length === 0 ? {} : { items }) }]);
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
/** Whether a prompt has this text in a list without a mark, as a build before the mark wrote it. */
const isBare = (prompt: string, body: string): boolean => `${prompt}\n`.includes(`\n- ${body}\n`);
const base = (key: string): string => key.replace(/@\d+$/u, "");
type Said = ReturnType<NonNullable<Talk["read"]>>;
/** A step's texts with their fate: read when an agent of the step read it, in an earlier attempt too; for a fan-out that has begun, the fate
 *  of the items that did not, unknown when any of them is. */
export function textFates(store: Store, adapter: Adapter | undefined, dir: string, step: StepView): readonly TextLine[] {
  const texts = store.textsOf(step.id);
  if (texts.length === 0) return [];
  let rounds: readonly SeenRound[] | undefined;
  try { rounds = adapter === undefined ? undefined : roundsSeen(inRun(dir).rounds, adapter, (key) => key.startsWith(`${step.id}#`)); } catch { rounds = undefined; }
  const read = adapter?.talk?.read;
  const books = new Map<string, Said>();
  /** What was said to the session of a round, asked once for each session; nothing when the harness cannot say. */
  const saidIn = (id: string, profile: string | undefined): Said => {
    const to: Session = { id, ...(profile === undefined ? {} : { profile }), ...(store.about.home === undefined ? {} : { home: store.about.home }) };
    const name = JSON.stringify(to);
    if (!books.has(name)) {
      try { books.set(name, read?.(to)); } catch { books.set(name, undefined); }
    }
    return books.get(name);
  };
  /** The fate of a text for the agents whose keys `isIts` takes, all of this step. */
  const fateOf = (nth: number, body: string, isIts: (key: string) => boolean): Fate => {
    if (rounds === undefined) return "unknown";
    const mark = noteOf(nth, body, basename(dir));
    const mine = rounds.filter(({ key }) => isIts(key));
    // A text in a round of the step is read by a reply of that round, or of a later round in the same session once the harness
    // answered the round that carried the text itself: only then does that session hold the text for the rounds after it.
    if (mine.some((one, at) => carries(one.text, mark) && (one.replied || (one.spoke && one.session !== undefined && mine.slice(at + 1).some((later) => later.replied && later.session === one.session))))) return "read";
    // A harness that shortens a conversation may write a message again, with words of its own around it and behind older replies. So
    // the last message that bears the mark decides.
    const said = read === undefined ? [] : mine.flatMap(({ session, profile }) => session === undefined ? [] : [saidIn(session, profile)]);
    if (said.some((messages) => messages?.findLast(({ text }) => carries(text, mark))?.replied)) return "read";
    // A build before the mark sent it, and nobody can look for it where that was.
    const rows = store.hadRows(nth).filter(({ key }) => isIts(key));
    if (rows.some(({ prompt }) => prompt === LIVE) || mine.some(({ text }) => isBare(text, body))) return "unknown";
    const live = rows.some(({ prompt }) => prompt === MARKED);
    const first = mine.findIndex(({ text }) => carries(text, mark));
    if (first < 0 && !live) return "unread";
    // It went out with its mark and no reply is known to have come after it.
    if (read !== undefined) return said.includes(undefined) ? "unknown" : "unread";
    // Without books only the rounds can say: no reply in them from the one that carried it on, not even one that broke off, is none at all.
    return live || mine.slice(first).some(({ replied, brokeOff }) => replied || brokeOff) ? "unknown" : "unread";
  };
  return texts.map(({ nth, body }) => {
    if (step.items === undefined) return { text: body, fate: fateOf(nth, body, () => true) };
    const missed = step.items.map(({ index, key }) => ({ index, fate: fateOf(nth, body, (one) => base(one) === base(key)) })).filter(({ fate }) => fate !== "read");
    if (missed.length === 0) return { text: body, fate: "read" };
    return { text: body, fate: missed.some(({ fate }) => fate === "unknown") ? "unknown" : "unread", items: missed.map(({ index }) => index) };
  });
}
