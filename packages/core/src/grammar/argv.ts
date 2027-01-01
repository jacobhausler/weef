import type { Residency, ValidateEnv } from "./env.ts";
import { isStr } from "./wire.ts";

// Residency is a host fact handed over as data, and a path the launcher did not probe reads absent.

/** Path segments that mean "this tree moves": a gate may not park on a path through one of them. */
const VOLATILE_SEGMENTS = new Set([
  ".worktrees", "worktrees", "grafts", "lanes", "scratch", "tmp", "cache", "workflows",
]);

type ArgvStatus = "unresolved" | "missing" | "unrooted" | "volatile" | "resident";

export type ArgvFinding = {
  readonly index: number;
  readonly entrypoint: string;
  readonly status: ArgvStatus;
  readonly detail: string;
};

/** A program that an argv names without a path: its place in the argv, and the file on PATH that was judged for it. */
export type JudgedProgram = { readonly at: number; readonly path: string };

const INTERPRETER = /^(?:python(?:\d+(?:\.\d+)?)?|pypy\d*|(?:ba)?sh|dash|zsh|ksh|perl|ruby|node(?:js)?)$/;
const RUN_TEMPLATE = /\{run\.[^}]+\}/;
const SHELL_COMBINED = /^-[A-Za-z]+$/;
const PYTHON_FLAG = /^-[bBdEhiIOPqRsSuvVx]+$/;
const SHELL_FLAG = /^-[abefhiklmnprstuvxBCEHPT]+$/;
const PYTHON_ARG_VALUE = new Set(["-W", "-X", "--check-hash-based-pycs"]);
const SHELL_ARG_VALUE = new Set(["-o", "-O"]);

const isAbsolute = (p: string): boolean => p.startsWith("/");
const basename = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
const segments = (p: string): string[] => p.split("/").filter((s) => s !== "" && s !== ".");
const under = (candidate: string, root: string): boolean => {
  const c = segments(candidate);
  const r = segments(root);
  return r.length > 0 && r.every((s, i) => c[i] === s);
};
function ancestorsOf(abs: string): string[] {
  const parts = segments(abs);
  const out: string[] = [];
  for (let i = parts.length - 1; i > 0; i -= 1) out.push("/" + parts.slice(0, i).join("/"));
  return out;
}

/** A path is not asked whether it may be executed: one that may not dies at spawn, named. */
export function probeOnHost(token: string, env: ValidateEnv): boolean {
  return token.includes("/") ? env.residency.isResidentFile(token) : which(token, env) !== undefined;
}

/** The launcher's PATH, searched in order; a file that may not be executed and a folder are passed over. */
function which(name: string, env: ValidateEnv): string | undefined {
  for (const dir of env.pathDirs ?? []) {
    const candidate = `${dir.replace(/\/+$/, "")}/${name}`;
    if (env.residency.isProgram(candidate)) return candidate;
  }
  return undefined;
}

/** Declared roots are boundaries, not permission for a symlink to escape them, and a volatile segment is refused
 *  before anything is stat'ed. `~` is not expanded, so a home-relative entry reads `unrooted`; a symlink loop
 *  resolves to the literal path. */
function entrypointResidency(token: string, env: ValidateEnv): { status: ArgvStatus; detail: string; path?: string } {
  if (token === "" || token.includes("\0") || token.includes("$") || token.includes("{") || token.includes("}"))
    return { status: "unresolved", detail: "entrypoint is not a literal path or PATH name" };
  if (!token.includes("/")) {
    // The row names the file, because the check starts that one and looks for no other.
    const found = which(token, env);
    if (found === undefined) return { status: "missing", detail: "entrypoint not found on PATH" };
    const { status, detail } = entrypointResidency(found, env);
    return { status, detail: `${detail}: PATH finds ${found} first`, path: found };
  }
  if (!isAbsolute(token)) return { status: "unrooted", detail: "relative entrypoint depends on the caller cwd" };
  // The comparison is asymmetric: the LITERAL path against the declared roots, only the RESOLVED
  // path against resolved roots; mapping both would refuse `/bin/foo` on a merged-usr host.
  const rawRoots = env.argvRoots;
  const realRoots = rawRoots.map((r) => env.residency.realpath(r));
  const resolved = env.residency.realpath(token);
  const volatile = new Set<string>();
  for (const [candidate, roots] of [[token, rawRoots], [resolved, realRoots]] as const) {
    const matching = roots.filter((r) => under(candidate, r));
    const base = matching.length > 0 ? matching.reduce((a, b) => (segments(b).length > segments(a).length ? b : a)) : undefined;
    for (const part of base === undefined ? segments(candidate) : segments(candidate).slice(segments(base).length))
      if (VOLATILE_SEGMENTS.has(part)) volatile.add(part);
  }
  if (volatile.size > 0) {
    const names = [...volatile].sort();
    const all = [...VOLATILE_SEGMENTS].join(", ");
    return {
      status: "volatile",
      detail: `folder${names.length > 1 ? "s" : ""} ${names.map((part) => `'${part}'`).join(", ")} on the path: `
        + `a program may not sit under ${all}, because a tree that holds such a folder may move`,
    };
  }
  if (!env.residency.isResidentFile(resolved))
    return { status: "missing", detail: "entrypoint absent or not a file at check time" };
  const literalRooted = rawRoots.some((r) => under(token, r));
  const resolvedRooted = realRoots.some((r) => under(resolved, r));
  if (!literalRooted || !resolvedRooted)
    return {
      status: "unrooted",
      detail: `entrypoint resolves outside the stable install roots [${rawRoots.join(", ")}]; `
        + "WEEF_ARGV_STABLE_ROOTS sets the ones after /opt, as a path-separated list that replaces them",
    };
  // A worktree that holds a whole declared root was vouched for with it.
  const inRoot = (dir: string): boolean => rawRoots.some((r) => under(dir, env.residency.realpath(r)));
  if (ancestorsOf(resolved).some((d) => env.residency.isLinkedWorktree(d) && inRoot(d)))
    return { status: "volatile", detail: "entrypoint is inside a linked git worktree" };
  return { status: "resident", detail: "literal and resolved path are under a stable install root" };
}

/** Nothing is asked of the machine about a path that still waits for a value: only what the path says is judged. */
const UNSEEN: Residency = { isResidentFile: () => true, isProgram: () => false, realpath: (path) => path, isLinkedWorktree: () => false };

/** The token with the best values for its `{run.KEY}`s: below a stable root, where the text before the first one leaves that open, and
 *  with what stands behind it inside that root where a root has such a folder. What is wrong even so, its author wrote. */
function atBest(token: string, { argvRoots }: ValidateEnv): string {
  const [before = "", ...after] = token.split(RUN_TEMPLATE);
  const root = argvRoots.find((r) => r.startsWith(before));
  const folders = new Set(argvRoots.flatMap(segments));
  const behind = ["", ...after].join("x").split("/").map((part) => folders.has(part) ? "x" : part).join("/");
  return `${root === undefined ? before : `${root}/`}${behind}`;
}

/** With `binds` a `{run.KEY}` is left for the launch, and `beyond` has what is wrong in the text around it; an inline `-c`/`-m`/`-e`
 *  payload, or an option's consumed argument, is data and never a script. */
export function argvResidency(
  argv: readonly string[], env: ValidateEnv, binds: boolean,
): { readonly findings: readonly ArgvFinding[]; readonly beyond: readonly ArgvFinding[]; readonly programs: readonly JudgedProgram[] } {
  const out: ArgvFinding[] = [];
  const beyond: ArgvFinding[] = [];
  const programs: JudgedProgram[] = [];
  const judged = { findings: out, beyond, programs };
  const check = (i: number, script = false): void => {
    const token = argv[i] as string;
    const waits = binds && RUN_TEMPLATE.test(token);
    const read = waits ? atBest(token, env) : token;
    const { path, ...verdict }: ReturnType<typeof entrypointResidency> = script && !isAbsolute(read)
      ? { status: "unrooted", detail: "script operand must be an absolute resident path" }
      : entrypointResidency(read, waits ? { ...env, residency: UNSEEN } : env);
    if (waits && verdict.status === "missing") return;
    if (verdict.status !== "resident") (waits ? beyond : out).push({ index: i, entrypoint: token, ...verdict });
    else if (path !== undefined) programs.push({ at: i, path });
  };
  let i = 0;
  check(i);
  while (basename(argv[i] as string) === "env") {
    i += 1;
    while (i < argv.length && (isStr(argv[i]) && ((argv[i] as string).startsWith("-") || (argv[i] as string).includes("=")))) {
      const token = argv[i] as string;
      if (token !== "--" && (token.startsWith("-") || token.startsWith("PATH="))) {
        out.push({
          index: i, entrypoint: "env", status: "unresolved",
          detail: "env options or PATH changes require an explicit resident argv",
        });
        return judged;
      }
      i += 1;
    }
    if (i === argv.length) return judged;
    check(i);
  }
  const program = basename(argv[i] as string);
  if (!INTERPRETER.test(program)) return judged;
  const isPython = program.startsWith("python") || program.startsWith("pypy");
  const isShell = program.endsWith("sh");
  i += 1;
  while (i < argv.length) {
    const token = argv[i] as string;
    const inline = isShell ? ["-"] : isPython ? ["-c", "-m", "-"] : ["-e", "-p", "-"];
    if (inline.includes(token) || (isShell && SHELL_COMBINED.test(token) && token.includes("c"))) break;
    if (token === "--") {
      i += 1;
      if (i < argv.length) check(i, true);
      break;
    }
    if ((isPython && PYTHON_ARG_VALUE.has(token)) || (isShell && SHELL_ARG_VALUE.has(token))) {
      i += 2;
      continue;
    }
    if (token.startsWith("-")) {
      const known = (isPython && (PYTHON_FLAG.test(token) || token.startsWith("-W") || token.startsWith("-X")))
        || (isShell && SHELL_FLAG.test(token));
      if (!known) {
        out.push({
          index: i, entrypoint: program, status: "unresolved",
          detail: "unsupported interpreter option; use an explicit resident script argv",
        });
        break;
      }
      i += 1;
      continue;
    }
    check(i, true);
    break;
  }
  return judged;
}
