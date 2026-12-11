# Track The Latest DSH Public Surface

## Problem

PTC Plus integrates with DSH services, request bindings, prompt assembly, session events, and CLI/profile installation through public extension surfaces. A literal compatibility version can become stale independently of those contracts, misrepresent newer releases as unsupported, and defer integration failures until maintainers manually update a label.

## Decision

PTC Plus must remain independently installable on unmodified official DSH distributions. Host source is read-only research evidence, not an implementation workspace for plugin features. Plugin changes must not patch host source or installed packages, introduce install-time host patches, or require a custom host build. Plugin-owned components, panels, styling, portals and public renderer replacements are valid UI choices within the consumed contracts; integration does not require every visual element or layout to be native. A locally invented extension declaration is not a published public capability. Choose among published surfaces according to the required user experience rather than assuming that a UI feature must become a historical message node. If none can satisfy the required behavior, record the actual limitation; do not substitute a custom distribution or present a compatibility fallback as delivery.

The compatibility target is the latest available DSH release. The manifest declares a bounded `engines.dsh` range for DSH-owned installation and startup preflight. Runtime interface selection depends on public extension contracts and observed live schemas, never on a DSH version comparison. An upstream default projection is not an extension ceiling: when public scoped registration and presentation support a plugin-owned capability, PTC Plus preserves that capability and its model-visible identity instead of deleting or renaming it to match the default. Deterministic normalization remains valid for a call that is outside the declared direct surface when the live schema proves one native target and the lowering preserves arguments, call identity, authority, and result semantics. Deterministic tests exercise the consumed contracts; model-backed and packaging acceptance runners use the installed DSH and record `dsh --version` in generated reports so failures remain attributable without turning the observed value into policy. The manifest range, its lockfile counterpart, package-admission tests and user guidance may name DSH versions to state and verify the admission contract. Those declarations do not select runtime interface branches.

Release discovery is separated from candidate verification. Verification targets are expressed as channels; the manifest range separately bounds Host admission. `compat/channels.json` is generated from the official dist-tags and records, per channel, the resolved host release, the tarball integrity of every host package whose published surface the plugin probes, and whether that channel may block a release: `latest` (newest published release) and `next` (in-flight release candidate) block, while `alpha` (a pre-adaptation for a line the host has not released yet) only reports. A probe package the release does not publish is recorded with the version and integrity that release's own dependency range resolves to, so the channel still names the bytes an install receives; a probe package the release neither publishes nor depends on is recorded as absent, and the install proof rejects a graph that contains one. These records are reproducibility evidence selected by the channel declarations; they are not compatibility allowlists or runtime branches. `npm run host:channels:update` is the only way to refresh them and starts from the registry; ordinary `verify` and the full branch of `check` make no registry request and validate the tracked manifest offline. The root manifest declares the official `next` channel for the DSH packages used by development, and `host:channels:graph` moves the lock onto the release that channel resolves to; the scheduled channel workflow runs it in the same commit as a channel change. Ordinary gates read whichever graph the lock froze and never resolve a tag.

The scheduled channel refresh resolves every channel from its dist-tag. When a channel moves it commits the regenerated manifest on an automation-owned branch, opens or updates one pull request, and dispatches the normal CI workflow once for that candidate. GitHub suppresses workflow runs from branch and pull-request events produced by the workflow's `GITHUB_TOKEN`, so the explicit dispatch is the candidate's only CI run. If no channel moved, the refresh writes the identical document and nothing is committed. The Host contract suite installs each channel on demand from the manifest into an ignored cache, proves the installed versions against the manifest, packs the plugin, and runs the execution-seam, RPC-codec, compressed Session persistence, and pathless Cordis companion contracts through a repository-external consumer that exposes the selected Host's public packages. `npm run test:host-contract -- <channel>` selects one channel, and the default selection is the blocking set. CI runs one job per channel and lets the `alpha` job report without failing the workflow. No compatibility run independently selects tags for DSH service packages, because their dist-tags need not move as one cohort.

The development-lock move is a mechanical convenience with one known limit. `host:channels:graph` re-pins the DSH declarations in `package.json` and then asks npm to resolve the graph, which works when the cohort already moved together in the lock. A development graph that still carries a large previous-release cohort (the lock holds far more `@deepseek-ai/dsh-*` packages than the manifest declares) makes npm reject the half-moved peer graph with `ERESOLVE`; the command then throws, and both `package.json` and `package-lock.json` are restored to the bytes the command found, so no partly moved graph is left behind. Because that command runs before the refresh workflow commits, a channel move waits for a maintainer to install the whole cohort and re-run the check, and `host:channels:verify` keeps reporting the drift until then. This limit touches release tooling only: the plugin's behaviour, its install proof and the compatibility claim a consumer reads are unaffected, and every gate that ships the package reads the tracked manifest rather than the development lock.

Preceding public contracts remain supported where capability detection is
unambiguous. Tools presentation is selected by the installed public schema;
Client contributions depend on their slots and supplied hooks rather than unused
package gates. Preset projection evidence takes precedence over the preceding
public session-summary field, and the current composer currency takes precedence
over the earlier session/interactions currency. This compatibility does not
extend to private stores or inferred binding state.

Compatibility decisions have one owner per public contract and execution
environment. `src/client-host-compat.js` owns Client preset reads and subscriptions
and composer compatibility. UI consumers own feature eligibility and slot
registration. `scripts/dsh-host-contract.mjs` owns selected-installation package
resolution, tools presentation, persona fields and public persistence plugin selection for development and
acceptance commands. Host runtime contracts remain in their existing focused
owners, including `internal/session-events.js`, `internal/settings-compat.js`, and
`internal/execution-seam-compat.js`, which owns which program-execution service the
plugin attaches to and the call shape and provider descriptors it presents for it
([ADR 0028](0028-attach-to-the-host-ptc-execution-seam.md)).
`internal/host-rpc.js` owns UI Remote service registration and withdrawal;
`src/client-rpc.js` owns Client mounting and result unwrapping. Both consume the
executable wire definitions in `internal/rpc-contract.js`. Binding and observation
owners supply operation handlers and retain their domain validation. Consumers
use these operations instead of repeating transport or field-generation checks.
Adapters preserve unknown evidence and public subscription disposal; they do not
cache session capabilities globally. Test-only persistence fixtures and explicit
offline journal migration retain their own lifecycles and validation contracts.

With scoped tool registries, the selected root owns model-direct entry lookup and
DSH's `ToolStep` owns admission. The shipped PTC root exposes its direct `run_code`
entry and renders its program SDK. PTC Plus preserves session execution and the
agent-scoped editor through that composition. Features that consume structured
program definitions use `ptc-root-adapter`. `internal/preset-ptc-adapter.js`
derives that row for official `AgentPreset` declarations through Cordis's public
`internal/config` hook, including official nested plugin groups. The optional
Host peer identifies the official declaration class. Raw Loader configuration
remains owned by DSH. Existing declarations restart through their public fibers;
withdrawal restores the source declarations. DSH retains generation ownership,
including the generation pinned by an already mounted Agent. A restart after
upgrading acquires the adapted generation. Custom root implementations retain
their own registration contract. This row constructs DSH's public `PtcToolRegistry` with the deployment's configuration.
`internal/host-tool-sdk.js` resolves the binding view from the accepted entry
and any public `origin` links an environment registry supplies. An accepted
batch can still hold the entry after the scope selects another root.
Step-scoped reads use the definitions DSH pins for the SDK and execution.
Derived edits pass the exact accepted definition through the Host pipeline.
Without inventory evidence the capability owner suspends inventory-dependent
plans. The Host SDK and independently selected result previews remain available.
The next accepted step records that suspension and withdraws earlier capability
instructions. The record preserves the session's selected settings on restart.
When structured inventory returns, the accepted capability plan supersedes the
suspension.

The session-log integration reads surface folding and plugin-record writes from
the Host package that publishes them. Hosts with a separate Session Store
supply that package as a peer. The session format and record identities continue
to be owned by the Host and the respective PTC Plus record producers.

## UI communication

Plugin UI calls use DSH's public Typert Remote and Gateway over the existing
`/api` carrier. The shared contract defines `ptcPlusBindings.invoke` and
`ptcPlusRepl.invoke`, each with an operation string, JSON payload, optional
cancellation signal and the domain result envelope. The Client unwraps only the
Gateway result layer. The Host owns authentication, origin checks, transport
cancellation and dispatch; a connection identity does not confer a draft locator.

The communication owner contributes one package definition containing the active
services. Disabling Global User Bindings withdraws its service and invocation;
REPL observation has its own eligibility checks. Service removal aborts pending
calls and invalidates retained references. Provider replacement cancels the old
requests and republishes active definitions through Cordis injection. Client
Remote mounting belongs to its calling fiber and is released with that fiber.
Writes are never retried by the adapter. Business owners preserve revision,
capability, storage and observation rules independently of transport.

## Alternatives considered

**Pin one verified DSH release.** A pin makes one historical environment reproducible but turns normal upstream progress into an artificial incompatibility and allows the implementation to drift from the release users actually install.

**Leave manifest admission unrestricted.** A wildcard admits Host versions beyond the compatibility boundary the package declares to users. The package therefore retains a bounded `engines.dsh` range, while capability checks select runtime interfaces. A range is an admission contract, not proof that every matching release has passed testing. Updating a Host within the range does not justify removing its bounds; moving a bound requires an explicit compatibility decision and relevant Host evidence. The packed contract suite runs the selected Host's public `evaluatePluginCompatibility` before importing plugin code; required service peers still establish package resolution.

**Treat the upstream default tool projection as an immutable plugin limit.** This avoids scoped presentation work, but discards capabilities that the public registry supports and can force valid model calls through lossy aliases. Defaults describe the host's built-in product choice; public extension contracts define what a plugin may add. Invalid out-of-surface calls may still be normalized when their intended native target is provable.

**Silently accept any installed version without recording it.** This avoids a gate but weakens failure attribution and benchmark reproducibility. Recording the observed version in generated acceptance output preserves evidence without coupling behavior to it.

## Consequences

Feature completion requires evidence from the actual packaged plugin running on the selected unmodified Host, including the affected user flow. Component fixtures and public-interface unit tests validate narrower properties; they do not prove that a required renderer exists or is loaded in that distribution. A clean code review and passing deterministic checks are separate from product acceptance. Both must cover the final change before a feature is described as delivered; commit and publish authorization remain separate user decisions.

Each upstream DSH release becomes the immediate compatibility target and must pass the public-surface, packaging, and model-backed checks appropriate to the change. The automated pull request makes an upstream tag movement an explicit source candidate; the lockfile and CI result keep its proof reproducible after the registry moves again. When a new target falls outside the declared range, its admission bounds must be reviewed and updated with the relevant evidence before claiming support. Historical reports remain attributable through generated runtime metadata or source comments, while a passing older run never substitutes for validation against the latest release.

The admission range is `>=0.2.1-0 <0.2.4 || >=0.3.0-alpha.1 <0.3.1`.
The added 0.3 line is bounded to the next minor release. Its packed contracts use
the official `0.3.0-alpha.1` graph with scoped `host` placement, public session
state envelopes, cell-scoped binding cancellation and automatic preset adoption.
The earlier line retains the packed `0.2.2-rc.5` and scoped-root evidence. Runtime
selection follows those public capabilities.
