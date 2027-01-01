import { isObject, type Json } from "./json.ts";

const REF = /\{run\.([^{}]*)\}/gu;

/** The texts of a step that a launch may fill, each changed. In any other place `{run.KEY}` is data, and stays.
 *  `by` patches are texts of the step too; where a patch names no `type`, the step's own is the one it is judged by. */
function withTexts(step: Json, change: (text: string) => string, patches = false, inherited?: unknown): Json {
  const some = (holder: Json, keys: readonly string[]): Json =>
    ({ ...holder, ...Object.fromEntries(keys.flatMap((key) => {
      const text = holder[key];
      return typeof text === "string" ? [[key, change(text)]] : [];
    })) });
  const each = (list: unknown): unknown => Array.isArray(list) ? list.map((text: unknown) => typeof text === "string" ? change(text) : text) : list;
  const { type: own, options, wait, fanout, bead_close: close, by } = step;
  const type = own ?? inherited;
  return {
    ...some(step, ["goal", "context", "question", "profile", "repo", "default_option", ...(type === "echo" ? ["output"] : [])]),
    ...(options === undefined ? {} : { options: each(options) }),
    ...(isObject(wait) && "until_argv" in wait ? { wait: { ...wait, until_argv: each(wait["until_argv"]) } } : {}),
    ...(isObject(close) ? { bead_close: some(close, ["store", "id", "actor"]) } : {}),
    ...(isObject(fanout) ? { fanout: {
      ...some(fanout, ["goal"]),
      ...(Array.isArray(fanout["items"]) ? { items: fanout["items"].map((item: unknown) => isObject(item) ? some(item, ["goal"]) : item) } : {}),
    } } : {}),
    ...(patches && isObject(by) ? { by: Object.fromEntries(Object.entries(by).map(([slot, cases]) => [slot, isObject(cases)
      ? Object.fromEntries(Object.entries(cases).map(([name, patch]) => [name, isObject(patch) ? withTexts(patch, change, true, type) : patch]))
      : cases])) } : {}),
  };
}

const stepsOf = ({ nodes }: Json): readonly unknown[] => Array.isArray(nodes) ? nodes : [];

export function keysOf(graph: Json): readonly string[] {
  const keys = new Set<string>();
  const look = (text: string): string => {
    for (const [, key = ""] of text.matchAll(REF)) keys.add(key);
    return text;
  };
  const { defaults } = graph;
  if (isObject(defaults)) {
    const context = defaults["context"];
    if (typeof context === "string") look(context);
  }
  for (const step of stepsOf(graph)) if (isObject(step)) withTexts(step, look);
  return [...keys].sort();
}

export const filled = (step: Json, values: Json): Json => withTexts(step, (text) => put(text, values), true);

const put = (text: string, values: Json): string => text.replace(REF, (whole, key: string) => Object.hasOwn(values, key) ? String(values[key]) : whole);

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
