// The scripted harness without sessions: every prompt starts a new conversation.
import scripted from "./scripted-adapter.ts";

const withoutSession = (argv: readonly string[]): readonly string[] =>
  argv.filter((word, at) => word !== "--session" && argv[at - 1] !== "--session");

export default {
  ...scripted,
  rules: () => ["One rule of the step."],
  start: (asked: Parameters<typeof scripted.start>[0]) => ({ ...scripted.start(asked), argv: withoutSession(scripted.start(asked).argv) as [string, ...string[]] }),
  hear: (printed: Parameters<typeof scripted.hear>[0]) => {
    const { session: _session, ...rest } = scripted.hear(printed);
    return rest;
  },
};
