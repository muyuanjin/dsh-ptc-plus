# Independent review

Run focused checks first. Ordinary guide edits and standalone additions of backend test files are eligible for exemption. The exact scope is defined by `reviewRequired` in [the commit gate](../scripts/review-findings.mjs). Deletions, changes to existing tests, runtime semantics, authoritative specifications, delivery controls and unknown paths require independent review. Treat a mixed candidate as one change.

For a required review, run `npm run review:start` on the stable checkout. Give the printed REVIEW line, task and relevant contract to an independent reviewer. Ask them to inspect the actual diff and challenge the affected behavior. A new start replaces prior approval. Fix findings and repeat focused checks before restarting review. The reviewer may concentrate on the repair and affected consumers.

Save the reviewer's reply outside the checkout. Its first line must be the supplied REVIEW line, followed by concrete observations and a final line of `VERDICT: NO FINDINGS` for a clean review. Record it with `npm run review:record -- <report-path>`. Incomplete reviews and findings block approval. Only the current review is kept locally. The hook cannot authenticate the reviewer.

Install the tracked hook once with `npm run hooks:install`. Run [verification](verification.md) with `npm run check` and stage the exact verified tree. Review and verification may run in either order. A different HEAD or tree requires fresh evidence. Run `git diff --check HEAD --` before committing. Never commit local reports or old review state.

If a review command crashed, confirm no operation is active before removing the directory printed by `git rev-parse --git-path review-findings/state.lock`.
