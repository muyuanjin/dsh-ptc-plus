# Separate refresh text from inventory recovery

A session choice can change availability without changing any contract text.
The refresh names newly available capabilities and changes in disclosure.
Withdrawals are counted without disclosing closed names. An incremental
notice relies on visible instructions. When those instructions are unavailable
or changed, the refresh includes the complete current plan.

Before handing a plan to the Host, PTC Plus writes its snapshot through
`appendPluginRecord` as `plugin:ptc-plus/capability-plan`. The delivered source
identifies the record by session, message ID and digest. Only an accepted
message activates a plan. A rejected proposal can leave an unreferenced
record, which retries with the same message and snapshot can reuse. The
record has no surface operation. Old inline snapshots remain readable.

An unchanged inventory is referenced by the ID of a full plan in the same
session after the last disablement. The refresh retains its own settings and
selection evidence. A null coverage field reuses the base statistics. Replay
reconstructs the plan and checks its complete digest and the delivered text
against the recorded inputs. A missing base invalidates the refresh. Historical
full messages remain readable. Offline readers need the event history for
referenced plans. A refresh can always establish a new full base after damage.
