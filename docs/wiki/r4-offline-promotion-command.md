# Offline promotion command

A trusted isolated test host can pass offlinePromotionCommand to createLifecycleHandlers. The ordinary extension never supplies it. Require both offlineFixtureOnly and worker.experimentalSyntheticOnly, an absolute fixture executable, fixed arguments, a matching synthetic policy and independent worker approval. Do not combine host injections.

The child receives the serialized request on stdin and PI_R4_OFFLINE_STAGE (review, primary, confirmation, guarded or canonical). Return one UTF-8 response on stdout within 16,000 bytes. The transport handles decoding and canonical consent. Accounting observes exchange invocation, not guaranteed child startup.

Use a network-denied environment with synthetic data. Private directories and an explicit environment do not isolate the filesystem or network. Abort requests kill the direct child. Cleanup follows close and can finish after a timeout is reported. Descendant control and power-loss cleanup are outside this contract.
