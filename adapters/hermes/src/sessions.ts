// Hermes's session store, read only; it records every call as the call ends, so a session's use is known while a round still works.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Placed, Session, Used } from "@weefco/weef";
import { rootOf } from "./homes.ts";

export type Bill = {
  readonly input: number; readonly output: number; readonly cached: number; readonly replies: number; readonly calls: number;
  /** In dollars. A session that a subscription pays for costs 0. */
  readonly cost?: number;
  readonly model?: string; readonly provider?: string; readonly lastAtMs?: number; readonly doing?: string;
};

const BUSY_MS = 500;

/** Hermes's store, to be read only, or nothing where there is none. The SQLite of macOS opens a WAL database with `readOnly`
 *  and then fails its first read while no process holds it open, so that read is made here, and `query_only` takes over. */
function opened(path: string): DatabaseSync | undefined {
  if (!existsSync(path)) return undefined;
  const db = new DatabaseSync(path, { readOnly: true, timeout: BUSY_MS });
  try {
    db.prepare("PRAGMA user_version").get();
    return db;
  } catch (cause) {
    db.close();
    if (!(cause instanceof Error) || !/unable to open database file/u.test(cause.message)) throw cause;
  }
  const second = new DatabaseSync(path, { timeout: BUSY_MS });
  second.exec("PRAGMA query_only = 1");
  return second;
}

/** What each session has cost so far. One that the store does not have is left out, and all are when there is no store
 *  or it has another shape: Hermes owns it and may change it. */
export function billsOf(home: string, sessions: readonly string[]): ReadonlyMap<string, Bill> {
  const path = join(home, "state.db");
  if (sessions.length === 0) return new Map();
  let db: DatabaseSync | undefined;
  try {
    db = opened(path);
    if (db === undefined) return new Map();
    const rows = db.prepare(`SELECT id, input_tokens, output_tokens, cache_read_tokens, api_call_count, tool_call_count,
      COALESCE(actual_cost_usd, estimated_cost_usd) AS cost, model, billing_provider, last_activity_at, last_activity_description
      FROM sessions WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(sessions));
    return new Map(rows.map((row) => {
      const number = (name: string): number => Number(row[name] ?? 0);
      const said = (name: string): string | undefined => typeof row[name] === "string" && row[name] !== "" ? row[name] : undefined;
      const [model, provider, doing] = [said("model"), said("billing_provider"), said("last_activity_description")];
      return [String(row["id"]), {
        input: number("input_tokens"), output: number("output_tokens"), cached: number("cache_read_tokens"),
        replies: number("api_call_count"), calls: number("tool_call_count"),
        ...(row["cost"] === null ? {} : { cost: number("cost") }), ...(model === undefined ? {} : { model }), ...(provider === undefined ? {} : { provider }),
        ...(row["last_activity_at"] === null ? {} : { lastAtMs: number("last_activity_at") * 1000 }), ...(doing === undefined ? {} : { doing }),
      }];
    }));
  } catch {
    return new Map();
  } finally {
    db?.close();
  }
}

/** How a request begins that a compaction says once more, because the agent that had it was still at work on it. */
const RESTATED = "[STILL IN PROGRESS — this is the active request";

/** The messages that were said to this session, in their order, each with whether a reply of the model came after it, or nothing when the
 *  books cannot be read. One without a reply ends where it says older requests once more, as the agent had those before. That can be behind
 *  a summary, or in `api_content` alone. */
export function readIn(session: string, home: string): readonly { readonly text: string; readonly replied: boolean }[] | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = opened(join(home, "state.db"));
    return db?.prepare(`SELECT COALESCE(content, '') || char(10) || COALESCE(api_content, '') AS text,
      id < (SELECT MAX(id) FROM messages WHERE session_id = ? AND role = 'assistant' AND (COALESCE(display_kind, '') = '' OR COALESCE(tool_calls, '') <> '')) AS replied
      FROM messages WHERE session_id = ? AND role = 'user' ORDER BY id`).all(session, session)
      .map(({ text, replied }) => ({ text: replied === 1 ? String(text) : String(text).split(RESTATED, 1).join(""), replied: replied === 1 }));
  } catch { return undefined; } finally { db?.close(); }
}

type Row = Readonly<Record<string, unknown>>;

/** Rows of a store, and none when there is no store, or it is busy or has another shape. */
function rowsOf(home: string, sql: string, ...values: readonly string[]): readonly Row[] {
  let db: DatabaseSync | undefined;
  try {
    db = opened(join(home, "state.db"));
    return db?.prepare(sql).all(...values) ?? [];
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

/** The session that a chat has now. The gateway keeps for each chat where its messages go, and one that serves several profiles keeps that in
 *  its own home. */
function sessionOf(chat: string, home: string): Row | undefined {
  const routes = [home, rootOf(home)].flatMap((place) => rowsOf(place, `SELECT json_extract(entry_json, '$.session_id') AS id, updated_at AS at
    FROM gateway_routing WHERE session_key = ?`, chat)).sort((one, other) => Number(other["at"]) - Number(one["at"]));
  // One that is not in this home is the chat of the same person with the bot of another profile. And one that was handed over to another
  // chat is of that one, although the gateway keeps the way to it from here.
  return routes.flatMap(({ id }) => rowsOf(home, "SELECT id, source FROM sessions WHERE id = ? AND session_key = ?", String(id), chat))[0];
}

/** The key of the chat that a session is of. Nothing for one that its chat has left, with `/new` for example: an app can go on with that, and
 *  nothing of it may reach the chat. And nothing for one that two chats are in, since a handover for example: nobody can tell which of them
 *  starts the run. */
export function keyOf(session: string, home: string): string | undefined {
  const [key, ...others] = new Set([home, rootOf(home)].flatMap((place) => rowsOf(place, "SELECT session_key AS key FROM gateway_routing WHERE json_extract(entry_json, '$.session_id') = ?", session))
    .map((row) => String(row["key"])));
  return key !== undefined && others.length === 0 && sessionOf(key, home)?.["id"] === session ? key : undefined;
}

/** Why a chat ends its session: `/new`, `/resume` and the like, or a rule that Hermes has for chats. Whoever closes one in an app gives
 *  another reason, and a session that is used again has none. */
const BY_THE_CHAT = "'session_reset', 'session_switch', 'idle', 'daily', 'suspended', 'resume_pending_expired'";

/** The session that hears of a run that this one started. It is the one that its chat has now, if the run was started in the chat, no other
 *  chat has or had one of the two, and nobody has used the first since the chat ended it. Else it is the session itself. */
export function chatNow({ id, chat }: Session, home: string): string {
  const [old] = chat === undefined ? [] : rowsOf(home, `SELECT source FROM sessions
    WHERE id = ? AND session_key = ? AND ended_at IS NOT NULL AND end_reason IN (${BY_THE_CHAT})`, id, chat);
  const now = old === undefined ? undefined : sessionOf(String(chat), home);
  // A client of the API may give its own session the key of a chat.
  return now !== undefined && now["source"] === old?.["source"] && keyOf(String(now["id"]), home) === chat ? String(now["id"]) : id;
}

const MARKS = ["_delegate_from", "_branched_from", "_reset_from", "_chat_adopted"].map((mark) => `json_extract(CASE WHEN json_valid(model_config) THEN model_config END, '$.${mark}')`).join(", ");

/** A session and those whose work it does: the one that it is a sub-agent of, and the one that it goes on for since that was too long. Hermes
 *  marks the first, and it marks a branch, what comes after a `/new` and a sub-agent that somebody made his chat: these have a session
 *  before them too, and do not work for it. */
export function worksFor(session: string, home: string): readonly Placed[] {
  return rowsOf(home, `WITH RECURSIVE line (id, folder, source, before, sub, branch, reset, adopted) AS (
      SELECT id, cwd, source, parent_session_id, ${MARKS} FROM sessions WHERE id = ?
      UNION SELECT above.id, above.cwd, above.source, above.parent_session_id, ${MARKS} FROM line JOIN sessions above ON above.id = line.before
        WHERE line.sub = above.id AND line.adopted IS NULL
          OR above.end_reason = 'compression' AND line.source <> 'tool' AND above.id NOT IN (IFNULL(line.sub, ''), IFNULL(line.branch, ''), IFNULL(line.reset, '')))
    SELECT id, IFNULL(folder, '') AS folder FROM line`, session).map(({ id, folder }) => ({ id: String(id), folder: String(folder) }));
}

/** Whether a session of this home has worked on the prompt with this id. */
export const hasHeard = (prompt: string, home: string): boolean =>
  rowsOf(home, "SELECT 1 FROM session_admissions WHERE request_id = ? AND outcome = 'completed' LIMIT 1", prompt).length > 0;

/** What a session has used so far. Nothing when the store does not say, which another build of Hermes may not. */
export function usedBy(session: string, home: string): Used | undefined {
  const file = join(home, "state.db");
  try {
    const db = opened(file);
    if (db === undefined) return undefined;
    try {
      return db.prepare(`SELECT COALESCE(input_tokens, 0) + COALESCE(cache_write_tokens, 0) AS input, COALESCE(input_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0)
        + COALESCE(output_tokens, 0) AS "all" FROM sessions WHERE id = ?`).get(session) as Used | undefined;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}
