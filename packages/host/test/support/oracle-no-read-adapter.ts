// The oracle conversation without a way to read its transcript: what became of a hand-over is unknown, never read.
import oracle from "./oracle-adapter.ts";
const { read: _read, ...talk } = oracle.talk ?? {};
export default { ...oracle, talk: talk as NonNullable<typeof oracle.talk> };
