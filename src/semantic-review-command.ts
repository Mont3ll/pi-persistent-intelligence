import type { SemanticAdapter } from "./semantic-assessment";
import { exchangeObserver } from "./semantic-exchange-accounting";

type Prepare = (run: (command: SemanticAdapter) => Promise<unknown>) => Promise<unknown>;

// Count the local adapter invocation. Child startup and provider delivery
// cannot be inferred from invoking the adapter.
export function observedReviewCommand(approved: () => boolean, prepare: Prepare): SemanticAdapter {
  return { async assess(request) {
    const record = exchangeObserver();
    let invoked = false;
    let received = false;
    const check = () => {
      if (approved() !== true) throw Error("typed_review_approval_changed");
    };
    try {
      check();
      const result = await prepare(async command => {
        if (invoked) throw Error("duplicate_review_command");
        check();
        record?.("intent");
        check();
        invoked = true;
        const response = await command.assess(request);
        received = true;
        return response;
      });
      if (!received) throw Error("missing_review_response");
      check();
      record?.("returned");
      return result;
    } catch (error) {
      try { record?.(!invoked ? "denied" : received ? "discarded" : "failed"); }
      catch { /* Preserve unresolved intent if storage is unavailable. */ }
      throw error;
    }
  }};
}
