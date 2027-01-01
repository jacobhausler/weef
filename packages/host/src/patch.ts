import * as Result from "effect/Result";
import type { Run } from "@weefco/weef-core";
import { isObject, type Json } from "./json.ts";
import { Refused } from "./refused.ts";
import { filled, valuesIn } from "./values.ts";

/** The graph of a run, to be changed or saved. Its texts have their values, so its contract no longer requires any; the defaults stay
 *  for a text that is still to come. `values` are those the run was started with: its document has them in the steps, and not in the
 *  context that the steps share. */
export function graphOf({ launch: { graph } }: Run, values?: Json): Json {
  const { run_context: contract, ...rest } = graph as Json;
  const defaults = isObject(contract) ? contract["defaults"] : undefined;
  return {
    ...rest,
    ...(isObject(rest["defaults"]) ? { defaults: filled(rest["defaults"], valuesIn(graph, values)) } : {}),
    ...(defaults === undefined ? {} : { run_context: { defaults } }),
  };
}

export function patched(run: Run, patch: unknown, values?: Json): Result.Result<Json, Refused> {
  if (!isObject(patch)) return Result.fail(new Refused("a patch is an object"));
  const strange = Object.keys(patch).filter((key) => key !== "nodes" && key !== "name");
  if (strange.length > 0) return Result.fail(new Refused(`a patch has 'nodes' and 'name', and not ${strange.join(", ")}`));
  const { nodes = {}, name } = patch;
  if (!isObject(nodes) || (Object.keys(nodes).length === 0 && name === undefined)) {
    return Result.fail(new Refused("a patch names a step and its changed fields, or another name"));
  }
  const graph = structuredClone(graphOf(run, values)) as Json & { readonly nodes: readonly Json[] };
  const unknown = Object.keys(nodes).filter((id) => !graph.nodes.some((node) => node["id"] === id));
  if (unknown.length > 0) {
    return Result.fail(new Refused(`the graph has no step ${unknown.join(", ")}: a patch edits steps, and a whole graph puts them in`));
  }
  const shared = isObject(graph["defaults"]) ? graph["defaults"]["context"] : undefined;
  const begins = (context: unknown): boolean => typeof context === "string" && typeof shared === "string" && context.startsWith(shared);
  const steps = graph.nodes.map((node): Result.Result<Json, Refused> => {
    const id = String(node["id"]);
    const change = nodes[id];
    if (change === undefined) return Result.succeed(node);
    if (!isObject(change) || Object.keys(change).length === 0) return Result.fail(new Refused(`the patch of ${id} is no object of fields`));
    if ("id" in change) return Result.fail(new Refused(`a patch cannot change the id of ${id}`));
    // Core fills this text after it has put the shared context in front of one that does not begin with it. One that does so only
    // with its values has to have them by then.
    const { context } = filled({ context: change["context"] }, valuesIn(graph, values));
    const own = begins(context) && !begins(change["context"]) ? { context } : {};
    return Result.succeed(Object.fromEntries(Object.entries({ ...node, ...change, ...own }).filter(([, value]) => value !== null)));
  });
  return Result.map(Result.all(steps), (readonly) => ({
    ...graph, ...(name === undefined ? {} : { name }),
    nodes: readonly,
  }));
}
