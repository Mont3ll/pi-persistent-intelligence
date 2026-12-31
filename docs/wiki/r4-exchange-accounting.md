# Offline assessment accounting

Run `/memory-semantic-queue exchange-status` to inspect the current store. Review and promotion reservations consume their respective budgets even if consent prevents an exchange. Reading this summary does not dispatch work or refund attempts.

Each observed stage has one outcome.

- `denied` means the adapter stopped before calling the exchange.
- `intent` means the final outcome is unknown. An interruption can leave this record before or after invocation. Do not infer dispatch or retry from it.
- `failed` includes exchange errors and timeouts.
- `discarded` means a response arrived but the adapter withheld it.
- `returned` means the adapter handed back a response. Downstream validation and governance can still reject it.

`unobserved` counts reservations without a recorded outcome or intent, including older queues and uninstrumented adapters. The event table stores job identifiers, stages and outcomes only. These counters cannot establish provider usage, billing or canonical writes.
