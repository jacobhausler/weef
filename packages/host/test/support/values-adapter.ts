// The stand-in adapter with a door that serves named profiles and bead_close, for tests of run values.
import type { Adapter } from "../../src/adapter.ts";
import base from "./standin-adapter.ts";

export const PROFILES = ["reader", "critic", "reviewer"] as const;

export default {
  ...base,
  name: "values",
  door: () => ({ profiles: [...PROFILES], serves: { bead_close: true } }),
  /** As an adapter does that looks into the home of a profile. */
  judge: ({ nodes }) => (nodes as unknown as readonly { readonly id: string; readonly profile?: string }[])
    .flatMap(({ id, profile }) => profile === undefined || PROFILES.some((name) => name === profile) ? [] : [{ step: id, why: `there is no home of '${profile}'` }]),
} satisfies Adapter;
