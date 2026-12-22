# Experimental durable promotion worker

Explicit synthetic integration only. No host lifecycle enqueue or drain, provider selection or production activation. PR69B F01 and remaining qualification are BLOCKED. Do not lower a live store's evidence policy. The synthetic-only flag is a caller declaration, not an adapter sandbox.

enqueuePromotion accepts a completed typed-review job's pending whole-turn fact candidate ID or an independent trusted instruction turn in guarded-project mode. These modes are separate. Typed review fences remain ineligible for automatic instruction promotion. Call drainPromotion with fresh approved adapters for one pending job. No raw transcript, assessor response, permit or credential is stored in promotion tables.

The first enqueue fixes a separate cumulative store cap (1–10000). Changed caps cannot dispatch. Each assessment reserves one stage in SQLite before calling the adapter. The review queue has its own accounting. Exhaustion before claim leaves work pending. Exhaustion during a job holds it without retry. At most one promotion is started per store. No coordination with callers outside this worker, billing enforcement, adapter cancellation or quota reset is provided.

Use /memory-semantic-queue promotion-status [offset] for counts and recent outcomes. Review missing sources and failed or interrupted jobs manually. After stopping all workers, acknowledgePromotion(root,id,true) can hold a started job with an absent owner PID. Never automatically resend, refund or infer absence of a canonical write from an interrupted job. SQLite accounting and canonical transactions commit separately. Reconcile receipts and canonical state first. No automatic recovery of ambiguous work, power-loss guarantee or atomic approval revocation.
