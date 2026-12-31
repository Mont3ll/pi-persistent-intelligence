// One bounded drain per lifecycle checkpoint. Never drop an agentEnd
// arriving between the startup scan and settlement of its promise.
export function createReviewScheduler() {
  let tail = Promise.resolve();
  return (checkpoint: () => Promise<void>): Promise<void> => {
    const result = tail.then(checkpoint);
    // Report errors to the caller without poisoning subsequent checkpoints.
    tail = result.catch(() => {});
    return result;
  };
}
