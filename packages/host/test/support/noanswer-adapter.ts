// A harness whose `endLeft` answers for no session at all.
import type { Adapter } from "../../src/adapter.ts";
import left from "./left-adapter.ts";

export default { ...left, name: "left", talk: { ...left.talk, endLeft: async () => [] } } satisfies Adapter;
