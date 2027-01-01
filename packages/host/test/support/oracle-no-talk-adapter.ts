// The oracle conversation of a harness without talk: it cannot be handed a text while an agent is at work.
import oracle from "./oracle-adapter.ts";
const { talk: _talk, ...adapter } = oracle;
export default adapter;
