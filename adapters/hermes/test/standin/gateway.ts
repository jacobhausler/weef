// A gateway of Hermes as far as the adapter talks to one, in the test's own process: a fresh ticket per connection, no
// `Origin`, a session resumed before its prompt, and one prompt for each `input_id`.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

const PROTOCOL = "hermes-gateway-v1";
const TICKET = "hermes-gateway-ticket.";

type Fields = Record<string, unknown>;
type Chat = { running: boolean; generation: number };
/** One prompt that a session took. */
export type Heard = { readonly session: string; readonly id: string; readonly text: string };
type Background = { readonly process: string; readonly session: string; readonly command: string; readonly sinceEpoch: number; readonly child: ChildProcess; exited: boolean };

export type StandinGateway = {
  readonly up: () => Promise<void>;
  readonly down: () => void;
  /** Makes a session, or changes whether it is in a turn. */
  readonly chat: (id: string, running: boolean) => void;
  /** A compaction that went on in a new session: who resumes the old one is given the new one, which has its processes. */
  readonly goesOn: (old: string, next: string) => void;
  /** The prompts the sessions took, each once. */
  readonly heard: readonly Heard[];
  /** Every `prompt.submit` that came, by its `input_id`: one that comes twice is taken once. */
  readonly submits: readonly string[];
  /** The method of every call that came, refused or not. */
  readonly calls: readonly string[];
  /** The texts that were handed to a turn. */
  readonly steered: readonly { readonly session: string; readonly text: string }[];
  /** Refuses a method with this word, until it is undefined again. */
  readonly refuse: (method: string, reason: string | undefined) => void;
  /** Starts a command in the background of a session, as the terminal tool does, and owns it there. */
  readonly background: (session: string, command: string) => { readonly process: string; readonly pid: number };
  /** How many connections the server has accepted. */
  readonly connections: () => number;
  /** Answers no `prompt.submit`, though it takes the prompt. */
  mute: boolean;
  /** It answers nothing while it is. */
  slow: boolean;
  /** Called after each answer has been sent, to make the next one hang or refuse. */
  after?: (method: string) => void;
};

/** The gateway that serves the Hermes home `home`, and no other. */
export function standinGateway(script: string, home: string): StandinGateway {
  const file = `${script}.gateway`;
  const chats = new Map<string, Chat>();
  const tips = new Map<string, string>();
  const refused = new Map<string, string>();
  const heard: Heard[] = [];
  const submits: string[] = [];
  const calls: string[] = [];
  const steered: { session: string; text: string }[] = [];
  const backgrounds = new Map<string, Background>();
  let accepted = 0;
  const tickets = new Set<string>();
  const open = new Set<Duplex>();
  let server: Server | undefined;

  /** The session of an agent is one that the stand-in `hermes` made. It works for as long as its process does. */
  const chatOf = (id: string): Chat | undefined => chats.get(id) ?? (existsSync(join(`${script}.sessions`, id)) ? { running: true, generation: 1 } : undefined);

  const no = (reason: string): never => { throw new Error(reason); };
  const only = (params: Fields, ...names: readonly string[]): void => {
    if (Object.keys(params).some((name) => !names.includes(name))) no("invalid_params");
  };
  const answer = (method: string, params: Fields, resumed: Set<string>): Fields => {
    calls.push(method);
    const reason = refused.get(method);
    if (reason !== undefined) no(reason);
    const asked = String(params["session_id"]);
    const session = method === "session.resume" ? tips.get(asked) ?? asked : asked;
    const chat = chatOf(session) ?? no("not_found");
    switch (method) {
      case "session.resume":
        only(params, "session_id", "omit_messages");
        resumed.add(session);
        return { session_id: session, stored_session_id: session, running: chat.running, execution_generation: chat.generation, pending: [] };
      case "prompt.submit": {
        only(params, "session_id", "text", "input_id", "queued", "unattended");
        const { text, input_id: id } = params;
        if (!resumed.has(session)) no("permission_denied");
        if (typeof text !== "string" || typeof id !== "string" || id === "" || id.length > 1024) return no("invalid_params");
        submits.push(id);
        const old = heard.find((one) => one.session === session && one.id === id);
        if (old !== undefined && old.text !== text) no("admission_conflict");
        if (old === undefined) heard.push({ session, id, text });
        return { admission_id: createHash("sha256").update(session + id).digest("hex"), status: "queued" };
      }
      case "session.steer": {
        only(params, "session_id", "text", "execution_generation");
        const { text, execution_generation: generation } = params;
        if (typeof text !== "string" || text.trim() === "" || typeof generation !== "number") return no("invalid_params");
        if (generation !== chat.generation) no("stale_generation");
        if (!chat.running) return { status: "rejected", execution_generation: generation };
        steered.push({ session, text });
        return { status: "queued", execution_generation: generation };
      }
      case "process.list": {
        only(params, "session_id", "profile");
        // Hermes lets a session go when its client ends and refuses its processes until a client resumes it.
        if (!resumed.has(session)) no("not_found");
        return { processes: [...backgrounds.values()].filter((one) => one.session === session).map((one) => ({
          session_id: one.process, command: one.command, status: one.exited || one.child.exitCode !== null ? "exited" : "running",
          started_epoch: one.sinceEpoch, exit_code: one.exited ? -9 : null, completion_reason: one.exited ? "killed" : null,
        })) };
      }
      case "process.kill": {
        only(params, "session_id", "process_id", "profile");
        if (!resumed.has(session)) no("not_found");
        const processId = params["process_id"];
        if (typeof processId !== "string" || processId === "") return no("invalid_params");
        const one = backgrounds.get(processId);
        if (one === undefined || one.session !== session) return no("process_not_found");
        const pid = one.child.pid ?? 0;
        if (one.exited || one.child.exitCode !== null) {
          if (pid > 0) { try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ } }
          return { status: "already_exited", session_id: one.process };
        }
        one.exited = true;
        if (pid > 0) { try { process.kill(-pid, "SIGKILL"); } catch { try { one.child.kill("SIGKILL"); } catch { /* gone */ } } }
        return { status: "killed", session_id: one.process, completion_reason: "killed", termination_source: "process.kill" };
      }
      default: return no("unknown_method");
    }
  };

  const quick = async (): Promise<void> => { while (gateway.slow) await sleep(20); };
  const gateway: StandinGateway = {
    heard, submits, calls, steered, mute: false, slow: false,
    refuse: (method, reason) => { if (reason === undefined) refused.delete(method); else refused.set(method, reason); },
    connections: () => accepted,
    background: (session, command) => {
      const child = spawn("/bin/sh", ["-c", command], { detached: true, stdio: "ignore" });
      child.unref();
      const processId = `proc_${createHash("sha256").update(`${session}:${command}:${String(Date.now())}:${String(child.pid)}`).digest("hex").slice(0, 12)}`;
      const one: Background = { process: processId, session, command, sinceEpoch: Date.now() / 1000, child, exited: false };
      child.once("exit", () => { one.exited = true; });
      backgrounds.set(processId, one);
      return { process: processId, pid: child.pid ?? 0 };
    },
    chat: (id, running) => {
      const { generation, running: was } = chats.get(id) ?? { generation: 0, running: false };
      chats.set(id, { running, generation: running && !was ? generation + 1 : generation });
    },
    goesOn: (old, next) => { tips.set(old, next); },
    up: async () => {
      server = createServer();
      server.on("upgrade", ({ url, headers }, socket: Duplex) => {
        const [protocol, ticket = ""] = String(headers["sec-websocket-protocol"]).split(", ");
        if (url !== "/api/ws" || headers.origin !== undefined || protocol !== PROTOCOL || !ticket.startsWith(TICKET) || tickets.has(ticket)) {
          socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
          return;
        }
        tickets.add(ticket);
        accepted += 1;
        open.add(socket);
        const accept = createHash("sha1").update(`${String(headers["sec-websocket-key"])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ${PROTOCOL}\r\n\r\n`);
        const resumed = new Set<string>();
        let rest = Buffer.alloc(0);
        socket.on("error", () => {});
        socket.on("close", () => { open.delete(socket); });
        socket.on("data", (chunk: Buffer) => {
          rest = Buffer.concat([rest, chunk]);
          for (let frame = frameOf(rest); frame !== undefined; frame = frameOf(rest)) {
            rest = rest.subarray(frame.length);
            if (frame.opcode === 8) { socket.end(framed(8, frame.body)); return; }
            if (frame.opcode !== 1) continue;
            const { id, method, params } = JSON.parse(frame.body.toString("utf8")) as { id: unknown; method: string; params: Fields };
            let said: Fields;
            try {
              said = { result: answer(method, params, resumed) };
            } catch (cause) {
              said = { error: { code: 4001, message: (cause as Error).message, data: { reason: (cause as Error).message } } };
            }
            if (gateway.mute && method === "prompt.submit") continue;
            // The real one sends what happens in the session between its answers.
            socket.write(framed(1, Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "event", params: {} }))));
            void quick().then(() => {
              if (socket.destroyed) return;
              socket.write(framed(1, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, ...said }))));
              gateway.after?.(method);
            });
          }
        });
      });
      await new Promise<void>((resolve) => { server?.listen(0, "127.0.0.1", resolve); });
      writeFileSync(file, JSON.stringify({ home, url: `ws://127.0.0.1:${String((server.address() as AddressInfo).port)}/api/ws`, protocol: PROTOCOL, ticket: TICKET }));
    },
    down: () => {
      rmSync(file, { force: true });
      for (const socket of open) socket.destroy();
      server?.close();
    },
  };
  return gateway;
}

function framed(opcode: number, body: Buffer): Buffer {
  const { length } = body;
  const head = length < 126 ? Buffer.from([0x80 | opcode, length]) : Buffer.from([0x80 | opcode, 126, length >> 8, length & 255]);
  return Buffer.concat([head, body]);
}

/** The first whole frame of what came. A client masks every one. */
function frameOf(bytes: Buffer): { readonly opcode: number; readonly body: Buffer; readonly length: number } | undefined {
  if (bytes.length < 2) return undefined;
  const short = (bytes[1] as number) & 127;
  const at = short === 126 ? 4 : short === 127 ? 10 : 2;
  if (bytes.length < at + 4) return undefined;
  const size = short === 126 ? bytes.readUInt16BE(2) : short === 127 ? Number(bytes.readBigUInt64BE(2)) : short;
  const length = at + 4 + size;
  if (bytes.length < length) return undefined;
  const mask = bytes.subarray(at, at + 4);
  const body = Buffer.from(bytes.subarray(at + 4, length).map((byte, index) => byte ^ (mask[index % 4] as number)));
  return { opcode: (bytes[0] as number) & 15, body, length };
}
