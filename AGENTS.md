# PTC Plus

Before changing behavior, consult [CONTEXT.md](CONTEXT.md). DSH owns authority and scheduling. Use published Host interfaces. PTC Plus owns continuity across cells, including unusual valid source. Preserve historical language semantics and distinguish live state, replay evidence and model-visible knowledge.

For bindings, compilation or replay, start with [ADR 0025](docs/adr/0025-use-versioned-logical-binding-identities.md), the [language proposal](docs/stateful-binding-updates-proposal.md) and [semantic validation](docs/semantic-validation.md). Trace failures through the responsible entry and its consumers. Update semantic obligations and test a counterexample.

Keep [Chinese](README.md) and [English](README.en.md) guidance aligned for user-visible changes. Record durable decisions in [ADRs](docs/adr/README.md).

Consult the applicable procedure before acting.

- Use [focused checks and change classification](docs/verification.md) during development.
- Follow [independent review](docs/review-procedure.md) for findings, parallel review lanes and commit finalization. Commit or push only with explicit authorization.
- Before preparing a release, read [publishing](docs/publishing.md), [coverage](docs/release-coverage.md) and [release notes](docs/release-notes.md).
- Model runs require explicit authorization and [configuration preflight](docs/evaluation.md#configuration-preflight).
