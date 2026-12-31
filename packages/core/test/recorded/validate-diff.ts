// Replay the committed mutation corpus through validate() and diff against the reference's recorded verdicts
// on accept/reject and (node, field) pair sets and counts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { corpusEnv } from "./corpus-env.ts";
import type { ValidateEnv } from "../../src/grammar/env.ts";
import { DoorFault, MAX_GRAPH_BYTES, type GraphWarning, type ValidateResult } from "../../src/grammar/errors.ts";
import { validate } from "../../src/grammar/validate.ts";
import { pairDiff, type DoubledRow, type PairRow } from "../support/pair-contract.ts";

type VerdictLike = {
  ok?: boolean;
  errors?: { node: unknown; field: string; msg: string }[];
  warnings?: { node: unknown; field: string; msg: string }[];
} | null;

/** The oracle also allows bare warning strings; only the addressed rows are comparable. */
function warningRows(warnings: readonly (string | GraphWarning)[]): readonly { node: unknown; field: string; msg: string }[] {
  return warnings.filter((w): w is GraphWarning => typeof w !== "string");
}

/** Which half of the reference's output the pair set is read from. */
type Compare = "errors" | "warnings" | "refused";

export type DiffRecord = {
  readonly id: string;
  readonly agree: boolean;
  readonly acceptMismatch: boolean;
  readonly okRef: boolean;
  readonly okMine: boolean;
  readonly refOnly: readonly PairRow[];
  readonly mineOnly: readonly PairRow[];
  /** Pairs whose row count differs from the reference's. */
  readonly doubled: readonly DoubledRow[];
};

/** The reference side of one diff: the pair channel and the wire bytes. */
type Reference = {
  /** `errors` compares rejection rows, `warnings` an acceptance's advisory rows, `refused` a document the door never read. */
  readonly compare: Compare;
  /** The bytes the door measured, for the ceiling that precedes any verdict. */
  readonly bytes?: number;
};

/** One graph, one verdict, one diff; `verdict` is the reference's parsed `--json` stdout. */
export function diffOne(
  id: string,
  verdict: VerdictLike,
  graphJson: unknown,
  env: ValidateEnv,
  reference: Reference = { compare: "errors" },
): DiffRecord {
  const { compare } = reference;
  const refList =
    compare === "refused" || verdict === null || !Array.isArray(verdict[compare])
      ? []
      : verdict[compare] ?? [];
  const okRef = compare === "refused" ? false : verdict !== null && verdict.ok === true;
  // A `DoorFault` writes no verdict, like an oversized or unparseable document, so it reads as a refusal.
  let result: ValidateResult | null = null;
  try {
    result = validate(graphJson, env);
  } catch (error) {
    if (!(error instanceof DoorFault)) throw error;
  }
  const okMine = result !== null && result.ok;
  const mineList =
    result === null
      ? []
      : result.ok
        ? compare === "warnings"
          ? warningRows(result.warnings)
          : []
        : compare === "refused"
          ? []
          : result.errors;
  // For a warning probe the accept side must agree too, or a refusal naming the same pairs would pass.
  const bytes = reference.bytes ?? Buffer.byteLength(JSON.stringify(graphJson) ?? "", "utf8");
  const acceptMismatch =
    compare === "refused" ? okMine && bytes <= MAX_GRAPH_BYTES : okRef !== okMine;
  const { refOnly, mineOnly, doubled } = pairDiff(mineList, refList);
  const agree = !acceptMismatch && refOnly.length === 0 && mineOnly.length === 0 && doubled.length === 0;
  return { id, agree, acceptMismatch, okRef, okMine, refOnly, mineOnly, doubled };
}

function readJsonl(path: string): Record<string, unknown>[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

type MutationRow = {
  readonly id: string;
  readonly expected: string;
  readonly exit_code: number;
  readonly envelope: VerdictLike;
};

/** The committed mutation corpus: one file and one recorded verdict per mutation. */
export function runMutations(dir: string): DiffRecord[] {
  const rows = readJsonl(join(dir, "verdicts.jsonl")) as unknown as MutationRow[];
  // The recorded fixtures scrub the env dir to `<PINNED-ENV>`; an absent directory of the same shape reproduces the pins.
  const env = corpusEnv({
    argvStableRoots: [join(dir, "env", "stable_root")],
  });
  return rows.map((row) => {
    const text = readFileSync(join(dir, `${row.id}.json`), "utf8");
    // A raw-bytes record (the malformed-JSON mutation) has no document; the text is what the door refuses.
    const graphJson = parseRecorded(text);
    const compare: Compare = row.expected === "warn" ? "warnings" : row.expected === "exit2" ? "refused" : "errors";
    return diffOne(row.id, row.envelope, graphJson, env, { compare, bytes: Buffer.byteLength(text, "utf8") });
  });
}

/** Python's json writes bare Infinity/NaN: `1e9999` is Infinity in JS and NaN needs a sentinel. */
const NAN_SENTINEL = "\u0000NaN";

function parseRecorded(text: string): unknown {
  try {
    return JSON.parse(
      text
        .replace(/-Infinity\b/g, "-1e9999")
        .replace(/\bInfinity\b/g, "1e9999")
        .replace(/\bNaN\b/g, JSON.stringify(NAN_SENTINEL)),
      (_key, value) => (value === NAN_SENTINEL ? Number.NaN : value),
    ) as unknown;
  } catch {
    return text;
  }
}
