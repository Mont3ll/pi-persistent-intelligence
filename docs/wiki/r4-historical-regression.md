# Historical regression scoring

Use separate typed and canonical regression plans. Only the historical typed development partition and exposed canonical holdout are selected. Neither supplies fresh confirmation.

Pass the exact UTF-8 corpus string and an independently frozen SHA-256 to prepareHistoricalRegression. Do not trim or normalize line endings. Preserve the original case mapping and reference digest. For the PR67 populations expect 30 typed cases and 103 canonical cases. Provide the returned cases and scoringManifest to the PR79 controller. The digest binds corpus bytes, original IDs, ordered mapping, transformed gold hashes and plan. Independently verify the source commit, scoring implementation and dependency inventory. A newly computed digest alone cannot establish historical provenance.

inspectHistoricalRegression uses the same corpus and config. It only inspects existing evidence. The verified campaign reader supplies committed predictions in the same pass as replay. Original worker bytes stay on disk. Typed normalized propositions retain offsets for the historical scorer. Failed normalized validation or diagnostic inconsistency yields an invalid prediction. Canonical text remains serialized. Uncommitted results and missing attempts supply no prediction. Each arm maps back to the original IDs and runs the original scorer with all selected references, including partial campaigns. Per-arm prediction hashes refer to ordered JSONL with a final LF per row. An empty prediction stream is the empty string.

Treat the evidence reader and full reports as restricted synthetic material. Only the existing summary is returned by ordinary campaign inspection. The controller hash changes with this revision. Preserve prior checkout and registry identities for prior evidence. Use fresh private registries for synthetic tests.

No actual historical execution, authorization, activation or threshold changes. The two original corpus hashes must be checked externally. Do not interpret valid hold fallback as genuine semantic success. Route counts are advisory and cannot authorize retention.

## Invalid canonical exchanges

A successful canonical worker envelope with validated telemetry, no typed diagnostic and a null response records a returned exchange. The replay sample uses the JSON text null. The historical prediction retains the original null value. Both scorers must withhold semantic credit. Conservative fallback remains a separate governance outcome. Continue to the next scheduled arm without retry. Worker failure, malformed telemetry and missing or uncommitted evidence remain separate outcomes. Campaign completion measures committed returns, not semantic validity.
