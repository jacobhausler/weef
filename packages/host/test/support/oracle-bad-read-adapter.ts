// The oracle conversation whose way to read the books throws: what became of a hand-over is not known, and no verb breaks on it.
import oracle from "./oracle-adapter.ts";
export default { ...oracle, talk: { ...oracle.talk, read: (): readonly string[] | undefined => { throw new Error("the books are shut"); } } };
