import { expect, test } from "bun:test";
import { createLifecycleHandlers, type LifecycleState } from "../../src/lifecycle";

test("reload closes agentEnd admission before reading late messages", async () => {
  // Reload only touches watcher state. No provider, filesystem or TTY is required.
  const state = { fsWatchers: [], syncTimer: null, syncDebounce: null,
    pendingUserMessages: [], pendingAssistantMessages: [] } as unknown as LifecycleState;
  const handlers = createLifecycleHandlers({} as Parameters<typeof createLifecycleHandlers>[0],
    state, {} as Parameters<typeof createLifecycleHandlers>[2]);
  let reads = 0;
  const late = { get messages() { reads++; throw new Error("closed session inspected a late turn"); } };
  const shutdown = handlers.sessionShutdown({ reason: "reload" });
  await handlers.agentEnd(late);
  await shutdown;
  await handlers.agentEnd(late);
  expect(reads).toBe(0);
  expect(state.pendingUserMessages).toHaveLength(0);
});
