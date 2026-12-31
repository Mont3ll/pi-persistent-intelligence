import { test, expect } from "bun:test";
import { observeExchange } from "../../src/semantic-exchange-accounting";
import { observedReviewCommand } from "../../src/semantic-review-command";
import type { SemanticRequest } from "../../src/semantic-assessment";

for (const mode of ["returned","denied","failed","discarded","intent_error","terminal_error"]) {
  test("configured review command accounting / " + mode, async () => {
    const events: string[] = [];
    let approved = true;
    let calls = 0;
    let cleaned = false;
    const adapter = observedReviewCommand(() => approved, async run => {
      try {
        return await run({async assess() {
          calls++;
          if (mode === "failed") throw Error("unavailable");
          if (mode === "discarded") approved = false;
          return {ok:true};
        }});
      } finally { cleaned = true; }
    });
    const result = observeExchange(event => {
      if (mode === "intent_error" && event === "intent") throw Error("storage");
      if (mode === "terminal_error" && event !== "intent") throw Error("storage");
      events.push(event);
      if (mode === "denied") approved = false;
    }, () => adapter.assess({} as SemanticRequest));
    if (mode === "returned") expect(await result).toEqual({ok:true});
    else await expect(result).rejects.toThrow();
    expect(calls).toBe(["denied","intent_error"].includes(mode) ? 0 : 1);
    expect(cleaned).toBe(true);
    expect(events).toEqual(mode === "intent_error" ? ["denied"] :
      mode === "terminal_error" ? ["intent"] : ["intent",mode]);
  });
}
