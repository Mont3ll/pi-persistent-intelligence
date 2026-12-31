# Offline paired replay v1

Use prepareReplay(partition, fixtures) from src/semantic-replay.ts with reviewed synthetic JSON only. No host, worker, credentials, files or network are supplied. The existing PR67 scorers and PR74 model-facing payloads are unchanged.

Fixtures have a unique opaque id (1–64 ASCII letters, digits, underscore or hyphen), kind and gold. Typed fixtures include turn. Canonical fixtures include candidate and rules. Gold is a serialized valid v1 response from independent annotation. A valid typed abstention denotes an empty reference set. Order and exact gold bytes matter. Empty populations, over 1,000 cases and duplicate arm inputs are rejected. This does not detect paraphrase leakage or enforce independent annotation across partitions.

Freeze the restricted manifest and plan identifier before collecting responses. Use regression for exposed cases and confirmation for independently labelled inputs. Never expose reference hashes to a model. The plan binds partition, case order, gold hashes and both arm fingerprints. It does not bind provider settings or establish independent execution.

Tasks alternate which arm comes first by case. Only payload and systemSupplement belong in the synthetic fixture. rehearseSynthetic runs trusted in-process regression callbacks sequentially. Do not connect a provider. An exception or non-string result stops further calls. Returned malformed text is scored as a response error. Attempts are volatile and cannot certify actual execution or survive a crash.

score accepts an array of id, plan, role, fingerprint and raw response string. Duplicate or foreign rows reject the batch. Omitted arms remain missing. A wrong arm fingerprint gets no credit. Keep reports restricted. The journal is a reconstructed association list, not a durable attempt ledger.

Typed expected, predicted and exact count propositions. Axis and joint matches require exact spans. Unsupported instructions include unmatched predicted instructions. Use exact/predicted and exact/expected for span precision and recall. Report joint/exact separately from joint/expected. Zero denominators are undefined. Canonical expected and exact count relations. Hold and clear counts use cases. Report fallback holds separately. They receive no correct decision credit. Paired transitions count reference units, including missing predictions. Extra predictions are tracked in arm totals. This is diagnostic scoring only and does not replace historical useful-route metrics or qualify a model.
