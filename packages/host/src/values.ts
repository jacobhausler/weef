import { referKeys } from "@weefco/weef-core";
import { isObject, type Json } from "./json.ts";

/** The keys of each `{run.KEY}` in a text that a launch may fill. */
export const keysOf = (graph: Json): readonly string[] => [...referKeys(graph as Parameters<typeof referKeys>[0])].sort();

function ownValues({ params, run_context: contract }: Json): Json {
  if (isObject(params)) {
    return Object.fromEntries(Object.entries(params).flatMap(([key, slot]) => {
      const fallback = isObject(slot) ? slot["default"] : undefined;
      return isObject(slot) && Object.hasOwn(slot, "default") ? [[key, fallback]] : [];
    }));
  }
  const defaults = isObject(contract) ? contract["defaults"] : undefined;
  return isObject(defaults) ? defaults : {};
}

export const valuesIn = (graph: Json, context: unknown): Json => ({ ...ownValues(graph), ...(isObject(context) ? context : {}) });

/** `default` is applied when a launch says none; `example` is a default only the saver said; `domain` is the list a `tune` slot
 * chooses from. */
export type Param = { readonly required: boolean; readonly desc?: string; readonly default?: string; readonly example?: string; readonly domain?: readonly string[] };

/** What a launch of a graph can say, by key. `declared` is what its saver said of the keys. */
export function paramsOf(graph: Json, declared: unknown): Readonly<Record<string, Param>> {
  const typed = isObject(graph["params"]) ? graph["params"] : undefined;
  const own = ownValues(graph);
  const said = typed ?? (isObject(declared) ? declared : {});
  return Object.fromEntries((typed === undefined ? keysOf(graph) : Object.keys(typed).sort()).map((key): [string, Param] => {
    const slot = said[key];
    const merged: Json = { ...(isObject(slot) ? slot : {}), ...(Object.hasOwn(own, key) ? { default: own[key] } : {}) };
    const desc = merged["desc"];
    const shown = merged["default"];
    const domain = merged["domain"];
    return [key, {
      required: !Object.hasOwn(own, key), ...(typeof desc === "string" ? { desc } : {}),
      ...(typeof shown === "string" && shown.trim() !== "" ? (Object.hasOwn(own, key) ? { default: shown } : { example: shown }) : {}),
      ...(Array.isArray(domain) && domain.every((one) => typeof one === "string") ? { domain } : {}),
    }];
  }));
}

export type Context = Json | string;
