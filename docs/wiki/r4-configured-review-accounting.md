# Configured typed review command

The existing opt-in typed review command now contributes to `/memory-semantic-queue exchange-status`. Its exchange boundary is the local command adapter invocation. A child startup failure, nonzero exit, timeout or invalid JSON counts as failed. A parsed response withheld after approval changes counts as discarded. A returned value still requires semantic validation.

PI checks approval before setup, immediately before invoking the adapter and after cleanup. Withdrawal cannot recall data already delivered to a child. A missing durable intent prevents invocation when observation is active. An unresolved intent requires reconciliation. Reservations remain consumed.

The command runs with the operator's filesystem and network privileges. These observations do not demonstrate remote dispatch, model usage or billing. No provider or promotion worker is enabled by this change.
