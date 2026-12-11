import { createClientRpc } from './client-rpc.js'
import { RPC_CONTRACTS } from '../internal/rpc-contract.js'
import { CONFIG_DEFAULTS, SETTINGS_NAMESPACE } from '../internal/config-spec.js'
import { createPtcToolView } from './client-tool-view.js'
import { createPtcSettingsView } from './client-settings-view.js'
import { createCapabilityCommandCard, createCapabilityRefreshView, createCapabilitySurfaceView } from './client-capabilities-view.js'
import { capabilityProfileConfiguration } from '../internal/runtime-config.js'
import { capabilityPolicyForConfig } from '../internal/capability-policy.js'
import { createReplView } from './client-repl-view.js'
import { createAuthoringView } from './client-authoring-view.js'
import { bindingToggleConversationDefinition } from './client-binding-toggle.js'
import { createIndicatorView } from './client-indicator-view.js'
import { createTypeScriptEditor } from './client-code-editor.js'
import { createBindingConsole } from './client-console.js'
import {
  createMenuChildrenEvidence,
  hostIconComponents,
  isHostComponent,
  isHostIconComponent,
  isIdleSessionComposer,
  publishSettingsCard,
  sessionUsesPtcPreset,
  useSessionPreset,
  watchCurrentSessionPreset,
} from './client-host-compat.js'
import {
  normalizeReplMemorySnapshot,
  normalizeReplMemoryView,
  unavailableReplMemorySnapshot,
} from '../internal/repl-memory-projection.js'
import { createBindingReviews } from './client-binding-review.js'
import { LOCALE_NS, SETTINGS_COPY } from './client-copy.js'
import { installStyles } from './client-styles.js'
import { featureEnabled, registerGated } from './client-feature-gates.js'
import { createCatalogOwner } from './client-catalog.js'
import { createUserBindingsWorkbench } from './client-workbench.js'
import { createBindingCommandAvailability, createCommandAccess, createReplObserver } from './client-transport.js'
import { createActionButton, resolvePrimitives } from './client-primitives.js'

/** Settings snapshot used until the installed generation serves a transport. */
const UNAVAILABLE_PREFERENCE = Object.freeze({
  status: 'unavailable',
  writable: false,
  value: CONFIG_DEFAULTS,
})

/**
 * Resolve the settings preference scope of the running generation without
 * depending on that generation publishing a particular transport name: the
 * current one serves `configForms` and the preceding one served
 * `settingsScope`. The plugin exposes the shipped Config defaults until a
 * transport appears, prefers the current one, and retains live alternatives.
 * A renamed or omitted transport degrades the settings surface instead of
 * suspending apply() before any contribution is registered.
 */
function createPreferenceScope(ctx) {
  const listeners = new Set()
  const registrations = new Map()
  let bound
  const notify = () => { for (const listener of [...listeners]) listener() }
  const sync = () => {
    const next = registrations.get('configForms') ?? registrations.get('settingsScope')
    if (bound === next) return
    bound = next
    notify()
  }
  const adopt = (name, scope) => {
    if (scope === undefined || scope === null) return undefined
    const registration = { scope }
    const unsubscribe = typeof scope.subscribe === 'function' ? scope.subscribe(() => {
      if (bound === registration) notify()
    }) : undefined
    registrations.set(name, registration)
    sync()
    return () => {
      unsubscribe?.()
      if (registrations.get(name) !== registration) return
      registrations.delete(name)
      sync()
    }
  }
  ctx.inject(['configForms'], scope => adopt('configForms', scope.configForms.get(SETTINGS_NAMESPACE)))
  ctx.inject(['settingsScope'], scope => adopt('settingsScope', scope.settingsScope.bind({ namespace: SETTINGS_NAMESPACE })))
  return Object.freeze({
    getSnapshot: () => bound?.scope.getSnapshot() ?? UNAVAILABLE_PREFERENCE,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set: (key, value) => bound?.scope.set(key, value),
    mutate: patch => bound?.scope.mutate(patch),
  })
}

export function createClientPlugin(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    let primitives
    try {
      primitives = require('@deepseek-ai/dsh-client-ui-primitives') ?? {}
    } catch {
      primitives = {}
    }
    const {
      Button,
      CodeBlock,
      DisclosureRow,
      Menu,
      MenuFallback,
      Modal,
      Select,
      Toast,
      Tooltip,
    } = resolvePrimitives(primitives, React, createPortal)
    const {
      check: IconCheckOutline14,
      chevron: IconChevronDownOutline14,
      inspect: IconInspectOutline12,
      sparkle: IconSparkle16,
      close: IconCloseOutline16,
      search: IconSearchOutline16,
      plus: IconPlusOutline16,
      refresh: IconRefreshOutline16,
      trash: IconTrashOutline16,
      edit: IconEditOutline16,
      play: IconPlayOutline16,
      stop: IconStopFill16,
    } = hostIconComponents(primitives)
    const h = React.createElement
    const TypeScriptEditor = createTypeScriptEditor(React)

    function IconButton({ icon: Icon, label, ...props }) {
      const button = h('button', { ...props, type: 'button', className: 'ptcPlusIconButton',
        'aria-label': label, title: label }, isHostIconComponent(Icon) ? h(Icon, { size: 16 }) : label)
      return isHostComponent(Tooltip) ? h(Tooltip, { label, delayMs: 400 }, button) : button
    }

    const ActionButton = createActionButton(React, Button)

    const BindingConsole = createBindingConsole(React, { TypeScriptEditor, IconButton, ActionButton,
      icons: { play: IconPlayOutline16, stop: IconStopFill16, reset: IconRefreshOutline16, clear: IconTrashOutline16 } })
    const { PTCPlusToolRow } = createPtcToolView(React, {
      CodeBlock, DisclosureRow, createPortal,
      icons: { chevron: IconChevronDownOutline14, check: IconCheckOutline14, inspect: IconInspectOutline12 },
    })

    async function apply(ctx) {
      const rpc = await createClientRpc(ctx)
      const preferenceScope = createPreferenceScope(ctx)
      ctx.effect(() => ctx.locale.register(LOCALE_NS, SETTINGS_COPY), 'ptc-plus: settings dictionaries')
      ctx.effect(installStyles, 'ptc-plus: client styles')

      async function callUserBindings(endpoint, payload = {}, signal = undefined) {
        if (!featureEnabled(preferenceScope.getSnapshot(), 'bindings')) {
          throw new Error('Global User Bindings are disabled')
        }
        const result = await rpc.call(
          RPC_CONTRACTS.bindings,
          endpoint,
          payload,
          signal,
        )
        if (result?.ok === true) return result.value
        const error = new Error(result?.error?.message ?? 'Global User Binding request failed')
        if (typeof result?.error?.code === 'string') error.code = result.error.code
        throw error
      }

      const catalogOwner = createCatalogOwner({ callUserBindings })
      ctx.effect(() => () => catalogOwner.dispose(), 'ptc-plus: binding catalog sources')
      const { useWorkbenchController, UserBindingsWorkbench, BindingsDialog } = createUserBindingsWorkbench(React, {
        TypeScriptEditor, BindingConsole, IconButton, ActionButton, CodeBlock, Modal, Select,
        catalogOwner,
        icons: {
          refresh: IconRefreshOutline16, plus: IconPlusOutline16, check: IconCheckOutline14,
          trash: IconTrashOutline16, edit: IconEditOutline16, search: IconSearchOutline16,
          chevron: IconChevronDownOutline14, close: IconCloseOutline16,
        },
      })
      const { observeRepl } = createReplObserver({ rpc, ctx })
      const capabilityCommands = createCommandAccess(ctx, 'capabilities')
      // The panel's binding rows write through the same `/binding` command a human
      // types, so they borrow its availability source instead of a second channel.
      const bindingCommands = createBindingCommandAvailability(ctx)
      const CapabilityCommandCard = createCapabilityCommandCard(React)
      const CapabilityRefreshButton = createCapabilityRefreshView(React, capabilityCommands)
      // One read serves both entrances. A request that names a session states that
      // session's declared face; a request that names none states the Host's own
      // declaration, which is the process-scope object set this entrance can state — a
      // preset's agent-scope entries exist only in a session's declared face.
      async function inspectSessionCatalog(sessionId, signal) {
        const result = await rpc.call(RPC_CONTRACTS.capabilities, 'session-catalog',
          typeof sessionId === 'string' && sessionId ? { sessionId } : {}, signal)
        if (result?.ok !== true) throw new Error(result?.error?.message ?? 'Session capability catalog unavailable')
        return result.value
      }
      // The capability page has one renderer. The session entry and the settings entry
      // both mount it; neither adds a column, a word, a control or a receipt of its own.
      const CapabilitySurface = createCapabilitySurfaceView(React, {
        commands: capabilityCommands, bindingCommands, Modal, Select, inspectSessionCatalog,
      })
      const { PTCPlusSettingsCard, PTCPlusSettingsDialog } = createPtcSettingsView(React, {
        ActionButton, BindingsDialog, Modal, Select, useWorkbenchController, CapabilityRefreshButton, CapabilitySurface,
        async inspectCapabilityTargets(signal) {
          const result = await rpc.call(RPC_CONTRACTS.capabilities, 'targets', {}, signal)
          if (result?.ok !== true) throw new Error(result?.error?.message ?? 'Capability refresh targets unavailable')
          return result.value
        },
        async inspectCapabilityPlans(signal) {
          const result = await rpc.call(RPC_CONTRACTS.capabilities, 'inspect', {}, signal)
          if (result?.ok !== true) throw new Error(result?.error?.message ?? 'Capability plans unavailable')
          return result.value
        },
        async inspectCapabilityAllocation(payload, signal) {
          const result = await rpc.call(RPC_CONTRACTS.capabilities, 'allocation', payload, signal)
          if (result?.ok !== true) throw new Error(result?.error?.message ?? 'Capability allocation unavailable')
          return result.value
        },
        // The settings page reads one icon: its navigation chevron. The search icon belonged to
        // the second renderer's toolbar row, which this page no longer has.
        icons: { chevron: IconChevronDownOutline14 },
      })
      const { ReplComposer, ReplConsole, ReplMemoryCard, replPopoverIsOpen, placeReplPopover, useObservedReplMemory } = createReplView(React, {
        CodeBlock, Select, featureEnabled, normalizeReplMemorySnapshot, normalizeReplMemoryView,
        unavailableReplMemorySnapshot,
        useSessionPreset, sessionUsesPtcPreset, useWorkbenchController, UserBindingsWorkbench,
        icons: { search: IconSearchOutline16, chevron: IconChevronDownOutline14 },
      })

      const settingsProps = () => ({ hooks: { ptcSettings: preferenceScope }, callUserBindings })
      const updateSetting = async (key, value) => {
        const before = preferenceScope.getSnapshot()
        if (before.status !== 'ready' || before.writable !== true
          || (key !== 'enabled' && !featureEnabled(before, 'plugin'))
          || (before.value?.[key] === value
            && !(key === 'bindingUpdates' && before.value.legacyBindingSettings === true))) return null
        if (key === 'bindingUpdates') {
          await preferenceScope.mutate([
            { op: 'set', path: ['bindingUpdates'], value },
            { op: 'set', path: ['legacyBindingSettings'], value: false },
          ])
        } else await preferenceScope.set(key, value)
        const after = preferenceScope.getSnapshot()
        return after.status === 'ready' && after.value?.[key] === value
          && (key !== 'bindingUpdates' || after.value.legacyBindingSettings !== true)
          ? 'status.applied' : 'status.conflict'
      }
      const updateCapabilityConfiguration = async configuration => {
        const before = preferenceScope.getSnapshot()
        if (before.status !== 'ready' || before.writable !== true || !featureEnabled(before, 'plugin')) throw new Error('Capability settings are not writable')
        const validated = capabilityProfileConfiguration(configuration)
        const synthesized = JSON.stringify(capabilityPolicyForConfig({ ...validated, capabilityPolicy: undefined }))
        const ops = Object.entries(validated)
          .filter(([key]) => key !== 'capabilityPolicy')
          .map(([key, value]) => ({ op: 'set', path: [key], value }))
        // A policy the rest of this configuration would synthesize belongs to no record: writing it
        // would freeze a synthesized bottom layer into the record and let the management switch
        // reach cells that must read 自动 (capability-surface §8.1c). The record may still hold one
        // from an earlier apply, so remove it with the service's own unset op instead of leaving it.
        const policyWritten = validated.capabilityPolicy !== undefined && validated.capabilityPolicy !== synthesized
        ops.push(policyWritten
          ? { op: 'set', path: ['capabilityPolicy'], value: validated.capabilityPolicy }
          : { op: 'unset', path: ['capabilityPolicy'] })
        await preferenceScope.mutate(ops)
        const after = preferenceScope.getSnapshot()
        const unchanged = Object.entries(validated).every(([key, value]) => key === 'capabilityPolicy'
          ? (policyWritten ? after.value?.capabilityPolicy === value : after.value?.capabilityPolicy === undefined)
          : after.value?.[key] === value)
        if (after.status !== 'ready' || !unchanged) throw new Error('Capability configuration was not applied')
        return 'status.applied'
      }
      // One gated-registration shape for every settings-driven contribution.
      const settingsGate = (feature, register) => ({
        subscribe: listener => preferenceScope.subscribe(listener),
        isEnabled: () => featureEnabled(preferenceScope.getSnapshot(), feature),
        register,
      })

      // The settings card's seat differs by DSH generation; the compat module
      // owns both contracts and why one publication serves them. The composer
      // entry points at whichever seat the installed generation declared.
      const settingsCard = publishSettingsCard(ctx, {
        bundleName: __PTC_PLUS_CLIENT_MODULE_ID__,
        locale: LOCALE_NS,
        injectProps: () => ({ ...settingsProps(), updateSetting, updateCapabilityConfiguration }),
        component: PTCPlusSettingsCard,
      })

      function ConfiguredToolRow(props) {
        const snapshot = React.useSyncExternalStore(preferenceScope.subscribe, preferenceScope.getSnapshot)
        return h(PTCPlusToolRow, { ...props, hoverEnabled: featureEnabled(snapshot, 'toolHover') })
      }

      ctx.slots.inject('tool.call.toolview', () => registerGated(ctx, settingsGate('toolView', () => {
        // Two rows share one eligibility decision; roll both back if either fails.
        const disposers = []
        try {
          // Keyed slots render the lowest priority. DSH's built-in views use zero.
          disposers.push(ctx.slots.register({
            name: 'tool.call.toolview', key: 'run_code', priority: -1, locale: LOCALE_NS,
          }, ConfiguredToolRow))
          disposers.push(ctx.slots.register({
            name: 'tool.call.toolview', key: 'edit_run_code', priority: -1, locale: LOCALE_NS,
          }, ConfiguredToolRow))
        } catch (error) {
          disposers.reverse().forEach(dispose => dispose())
          throw error
        }
        return () => disposers.reverse().forEach(dispose => dispose())
      })))

      ctx.inject(['sessions'], (viewScope) => {
        const hideComposer = sessionId => viewScope.effect(() => viewScope.slots.inject(
          'conversation.composer', () => viewScope.slots.register({
            name: 'conversation.composer', priority: 100,
            select: owner => isIdleSessionComposer(owner, sessionId) ? true : null,
          }, ReplComposer),
        ))
        viewScope.slots.inject('conversation.view', () => {
          // The REPL tab needs both the settings gate and the session preset.
          let preset
          return registerGated(viewScope, {
            subscribe: listener => {
              const unsubscribePreset = watchCurrentSessionPreset(viewScope.sessions, value => {
                preset = value
                listener()
              })
              const unsubscribeSettings = preferenceScope.subscribe(listener)
              return () => { unsubscribePreset(); unsubscribeSettings() }
            },
            isEnabled: () => featureEnabled(preferenceScope.getSnapshot(), 'replView')
              && sessionUsesPtcPreset(preset),
            register: () => viewScope.slots.register({
              // A plugin contribution trails the Host's own tabs: chat is 0 and the
              // experimental statistics tab is 40, and a REPL tab that sorts before them
              // pushes a Host tab to the right of a plugin's.
              name: 'conversation.view', id: 'ptc-plus-repl', label: 'REPL', order: 50,
              locale: LOCALE_NS, inject: () => ({ ...settingsProps(), hideComposer, observeRepl }),
            }, props => typeof props.useProjection === 'function' ? h(ReplConsole, props) : null),
          })
        })
      })

      const bindingReviews = createBindingReviews(callUserBindings)
      ctx.effect(() => () => bindingReviews.dispose())
      ctx.on('connection/reset', () => bindingReviews.reset())

      function useBindingReview(sessionId) {
        const review = bindingReviews.forSession(sessionId)
        const view = React.useSyncExternalStore(review.subscribe, review.getSnapshot)
        return [review, view]
      }

      const subscribeReset = listener => ctx.on('connection/reset', listener)
      // One probe answer serves every session's composer entry for this Client.
      const menuChildren = createMenuChildrenEvidence()
      const { BindingAuthorButton, BindingReviewDock, BindingCommandCard } = createAuthoringView(React, {
        ActionButton, IconButton, Menu, MenuFallback, Toast, Tooltip, CodeBlock, Modal, createPortal, BindingsDialog, PTCPlusSettingsDialog,
        useWorkbenchController, useBindingReview, catalogOwner, callUserBindings, subscribeReset,
        settingsCardSeat: settingsCard.seat, updateSetting, updateCapabilityConfiguration, menuChildren, SessionCapabilityControls: CapabilitySurface,
        icons: {
          sparkle: IconSparkle16, chevron: IconChevronDownOutline14,
          close: IconCloseOutline16, check: IconCheckOutline14,
        },
      })
      const { PTCPlusSessionIndicator } = createIndicatorView(React, {
        featureEnabled, useSessionPreset, sessionUsesPtcPreset,
        normalizeReplMemorySnapshot, unavailableReplMemorySnapshot,
        ReplMemoryCard, replPopoverIsOpen, placeReplPopover,
        catalogOwner, subscribeReset,
        useObservedReplMemory, observeRepl,
      })

      ctx.slots.inject('conversation.session.header.actions', () => registerGated(ctx, settingsGate('plugin', () => ctx.slots.register({
        name: 'conversation.session.header.actions', id: 'ptc-plus-active', order: -9, locale: LOCALE_NS,
        inject: settingsProps,
      }, props => typeof props.useProjection === 'function' ? h(PTCPlusSessionIndicator, props) : null))))
      ctx.slots.inject('conversation.chat.commandview', () => registerGated(ctx, settingsGate('bindings', () => ctx.slots.register({
        name: 'conversation.chat.commandview', key: 'binding', locale: LOCALE_NS,
        inject: settingsProps,
      }, props => h(BindingCommandCard, { ...props, key: props.node.commandId })))))
      ctx.slots.inject('conversation.chat.commandview', () => registerGated(ctx, settingsGate('plugin', () => ctx.slots.register({
        name: 'conversation.chat.commandview', key: 'capabilities', locale: LOCALE_NS,
      }, props => h(CapabilityCommandCard, props)))))
      ctx.inject(['uiConversation'], scope => scope.effect(() => scope.uiConversation.events.register(bindingToggleConversationDefinition),
        'ptc-plus binding configuration receipts'))
      ctx.slots.inject('conversation.chat.node', () => ctx.effect(() => ctx.slots.register({
        name: 'conversation.chat.node', key: 'ptc-plus-binding-toggle', locale: LOCALE_NS,
      }, ({ node, t }) => h('p', { className: 'ptcPlusCapabilityReceipt', role: 'status' },
        t(node.data.enabled ? 'bindings.toggleEnabled' : 'bindings.toggleDisabled', { name: node.data.name }))), 'ptc-plus binding configuration receipt renderer'))
      ctx.slots.inject('conversation.input.dock', () => ctx.slots.inject('conversation.input.left', () =>
        registerGated(ctx, settingsGate('bindings', () => ctx.slots.register({
          name: 'conversation.input.dock', id: 'ptc-plus-binding-review', order: -30, locale: LOCALE_NS,
        }, props => typeof props.useProjection === 'function' && props.sessionId !== undefined
          ? h(BindingReviewDock, { ...props, key: props.sessionId }) : null)))))
      // The composer binding entry belongs to the PTC surface, exactly like the
      // header indicator and the REPL tab. A non-PTC session keeps plugin
      // settings and `/binding` command cards, but shows no binding shortcut and
      // issues no command-directory read for it.
      ctx.inject(['sessions'], (viewScope) => {
        let preset
        viewScope.slots.inject('conversation.input.left', () => registerGated(viewScope, {
          subscribe: listener => {
            const unsubscribePreset = watchCurrentSessionPreset(viewScope.sessions, value => {
              preset = value
              listener()
            })
            const unsubscribeSettings = preferenceScope.subscribe(listener)
            return () => { unsubscribePreset(); unsubscribeSettings() }
          },
          isEnabled: () => sessionUsesPtcPreset(preset)
            && featureEnabled(preferenceScope.getSnapshot(), 'plugin'),
          register: () => ctx.slots.register({
            name: 'conversation.input.left', id: 'ptc-plus-binding-author', order: 20, locale: LOCALE_NS,
            inject: sessionId => ({
              hooks: { ptcSettings: preferenceScope, bindingCommand: bindingCommands.source(sessionId),
                capabilityCommand: capabilityCommands.source(sessionId) },
            }),
          }, props => props.sessionId === undefined ? null : h(BindingAuthorButton, { ...props, key: props.sessionId })),
        }))
      })
    }

    return {
      apply,
      inject: ['slots', 'locale', 'connection', 'remote'],
    }
}
