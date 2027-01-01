import type { JsonValue } from "./types.ts";
import { isJsonObject } from "../json.ts";
import { laneCeiling } from "./graph-walk.ts";
import { arr, isArr, isStr, obj } from "./wire.ts";
import type { Dict } from "./wire.ts";

// An explicit null counts as absent, so it cannot block a default.

/** Whether a text begins with another one and not in the middle of a word: `rainbow` does not begin with `rain`. */
const beginsWith = (text: string, start: string): boolean =>
  text.startsWith(start) && !(/[\p{L}\p{N}_]$/u.test(start) && /^[\p{L}\p{N}_]/u.test(text.slice(start.length)));

/** `says` gives a text its values. A context that begins with the shared one, as it is written or as it comes out, does not get it again. */
export function bakeDefaults(graph: Dict, says: (text: string) => string = (text) => text): Dict {
  const defaults = obj(graph["defaults"]) ?? {};
  const nodes = arr(graph["nodes"]).map((raw) => {
    if (!isJsonObject(raw)) return raw;
    const n: Record<string, JsonValue> = { ...raw };
    const partial = defaults["after_partial"];
    if (partial !== undefined && (n["after_partial"] === undefined || n["after_partial"] === null) && (n["type"] === undefined || n["type"] === "agent" || n["type"] === "gate" || n["type"] === "join")) {
      n["after_partial"] = partial;
    }
    if (n["type"] !== undefined && n["type"] !== "agent") return n;
    for (const k of ["max_turns", "timeout"] as const) {
      const ceiling = laneCeiling(n, defaults, k).ceiling;
      if ((n[k] === undefined || n[k] === null) && ceiling !== undefined) n[k] = ceiling;
    }
    for (const k of ["schema", "reasoning", "provider", "model"] as const) {
      const dv = defaults[k];
      if ((n[k] === undefined || n[k] === null) && dv !== undefined && dv !== null) n[k] = dv;
    }
    const fbm = defaults["fallback_models"];
    if ((n["fallback_models"] === undefined || n["fallback_models"] === null) && isArr(fbm)) n["fallback_models"] = [...fbm];
    const rt = defaults["retry"];
    if ((n["retry"] === undefined || n["retry"] === null) && isJsonObject(rt)) n["retry"] = { ...rt };
    if ((n["require_route"] === undefined || n["require_route"] === null) && "require_route" in defaults) {
      n["require_route"] = defaults["require_route"];
    }
    const pre = isStr(defaults["context"]) ? defaults["context"] : "";
    const own = isStr(n["context"]) ? n["context"] : "";
    if (pre !== "" && !own.startsWith(pre) && !beginsWith(says(own), says(pre))) n["context"] = pre + (own !== "" ? `\n\n${own}` : "");
    return n;
  });
  return { ...graph, nodes: nodes };
}
