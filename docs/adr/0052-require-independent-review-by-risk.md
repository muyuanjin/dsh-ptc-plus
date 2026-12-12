# Require independent review by risk

## Decision

This supersedes ADR 0016 and ADR 0026. A plan and per-lane evidence let large changes reuse unaffected reviews, but even a guide edit required partitioning and exclusions. Keep one independent report for changes that can alter semantics, verification or release controls. Allow only bounded guide edits and new standalone tests to omit review. Unknown changes require review.

The [commit procedure](../review-procedure.md) binds each review attempt to HEAD and the source tree. Restarting retires the previous attempt. The hook independently requires the verified source and index to agree. Local reports assume a trusted contributor and cannot prove authorship. A changed candidate needs fresh confirmation, even if only one part changed.

## Consequences

The hook ignores obsolete approvals. Finish any open findings before migration. Keep lasting limitations in the affected contract and reproducible defects in tests. There is no plan, findings archive or separate finalization command.
