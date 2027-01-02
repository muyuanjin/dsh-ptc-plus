import { useHoverIntent } from './client-hover-intent.js'
import { bindingDraftProjection, bindingReviewStatus } from './client-binding-review.js'
import { bindingModelPreferences } from '../internal/user-binding-model-context.js'
import { capabilityCommandText } from './client-capabilities-view.js'
import { featureEnabled } from './client-feature-gates.js'
import {
  MENU_CHILDREN_PROBE_SENTINEL,
  isHostComponent,
  isHostIconComponent,
  readMenuChildrenProbe,
} from './client-host-compat.js'

/**
 * Hover dwell before the composer entry opens its menu. The entry sits inside the
 * composer, so a pointer merely crossing it must not drop a menu over the input;
 * click and keyboard paths stay immediate.
 */
const HOVER_DWELL_MS = 150

/**
 * Authoring surfaces: the composer entry menu, the binding review dock and the
 * command card. The review registry, catalog source and workbench controller
 * stay owned by the entry and arrive as dependencies.
 */
export function createAuthoringView(React, deps) {
  const {
    ActionButton, IconButton, Menu, MenuFallback, Toast, Tooltip, CodeBlock, Modal, createPortal, BindingsDialog, PTCPlusSettingsDialog,
    useWorkbenchController, useBindingReview, catalogOwner, callUserBindings, subscribeReset,
    settingsCardSeat, updateSetting, updateCapabilityConfiguration, menuChildren, SessionCapabilityControls,
    icons: {
      sparkle: IconSparkle16, chevron: IconChevronDownOutline14,
      close: IconCloseOutline16, check: IconCheckOutline14,
    },
  } = deps
  const h = React.createElement

  function EnlargeIcon() {
    return h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
      h('path', { d: 'M6 2H2v4m8-4h4v4M2 10v4h4m8-4v4h-4', stroke: 'currentColor', strokeWidth: 1.5,
        strokeLinecap: 'round', strokeLinejoin: 'round' }))
  }

  function RestoreIcon() {
    return h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
      h('path', { d: 'M2 6h4V2m4 0v4h4M6 14v-4H2m12 0h-4v4', stroke: 'currentColor', strokeWidth: 1.5,
        strokeLinecap: 'round', strokeLinejoin: 'round' }))
  }

  function ReviewCloseIcon() {
    return h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
      h('path', { d: 'm4 4 8 8m0-8-8 8', stroke: 'currentColor', strokeWidth: 1.5,
        strokeLinecap: 'round' }))
  }

  /**
   * Where the settings card lives on the installed generation.
   *
   * The compat module reports the seat the host declared rather than the
   * generation, so this copy names the place a user can open now. An undeclared
   * seat carries no location evidence and keeps the generic settings label.
   */
  const settingsPath = t => t({
    'settings.plugin.item': 'settings.pathSettings',
    'plugins.row.config': 'settings.pathPlugins',
  }[settingsCardSeat?.()] ?? 'settings.menuEntry')

  function BindingAuthorButton({
    sessionId, t, useInput, inputActions, usePtcSettings, useBindingCommand, useCapabilityCommand,
  }) {
    const input = useInput?.(snapshot => snapshot)
    const available = useBindingCommand(snapshot => snapshot)
    // The capability command source publishes nothing until a session observes it, and
    // this entry is the surface that keeps it observed while mounted. Its value decides
    // no branch here: whether `/capabilities` is listed is the command's own answer when
    // it runs, so the refresh shortcut stays usable and the refusal carries its reason.
    useCapabilityCommand?.(() => undefined)
    const settings = usePtcSettings(snapshot => snapshot)
    const [review, view] = useBindingReview(sessionId)
    const anchorRef = React.useRef(null)
    const attachAnchor = React.useCallback(element => {
      anchorRef.current = element
      review.access = element
    }, [review])
    const menuBodyRef = React.useRef(null)
    const reloadItemRef = React.useRef(null)
    const disabledGroupRef = React.useRef(null)
    const [disabledOpen, setDisabledOpen] = React.useState(false)
    const focused = React.useRef(false)
    const dialogReturnFocus = React.useRef(null)
    const hoverTimer = React.useRef(undefined)
    const [menu, setMenu] = React.useState(null)
    const [managing, setManaging] = React.useState(false)
    const [capabilitiesOpen, setCapabilitiesOpen] = React.useState(false)
    const [settingsOpen, setSettingsOpen] = React.useState(false)
    // The composer entry's four actions live in the host Menu's `children`
    // region. Preceding Clients accept that prop and mount nothing, so the entry
    // probes the installed primitive once and uses its own Menu fallback when
    // that public region is absent.
    const probeRef = React.useRef(null)
    const [probing, setProbing] = React.useState(() => menuChildren.supported() === undefined)
    const ComposerMenu = menuChildren.supported() === false ? MenuFallback : Menu
    // The menu catalog and the workbench catalog are independent sources: a
    // read or write in one never invalidates the other's in-flight request.
    const catalogSource = React.useMemo(() => catalogOwner.claim(), [catalogOwner])
    const catalogState = React.useSyncExternalStore(catalogSource.subscribe, catalogSource.getSnapshot)
    const catalog = catalogState.catalog
    const catalogStatus = catalogState.status
    const catalogError = catalogState.error
    // Rows act on the catalog already on screen. A background read keeps them
    // usable; only a write in flight blocks a second toggle on the same menu.
    const catalogReady = catalog !== null && catalogStatus !== 'writing'
    const catalogFocus = React.useRef(null)
    const toastSequence = React.useRef(0)
    const [toast, setToast] = React.useState(null)
    const hasDraft = featureEnabled(settings, 'bindings') && view.mounted && view.candidate !== null && view.action === null
    const quickAccess = featureEnabled(settings, 'authorButton')
    const pluginEnabled = featureEnabled(settings, 'plugin') && (hasDraft || featureEnabled(settings, 'ptcMenu'))
    const canPrefill = typeof useInput === 'function' && typeof inputActions?.setDraft === 'function'
    const canAuthor = quickAccess && available && canPrefill
    const canRefresh = pluginEnabled && settings.status === 'ready' && settings.writable === true && canPrefill
    const menuOpen = pluginEnabled && view.reachable && !managing && !capabilitiesOpen && !settingsOpen
      && menu !== null && menu.key === view.candidateKey
    // The dialog owns the management session; losing the input surface only
    // suspends reads, so a draft survives a temporary Host takeover.
    const workbench = useWorkbenchController({
      enabled: quickAccess && managing, active: view.reachable, callUserBindings,
    })
    React.useEffect(() => {
      if (!quickAccess) {
        setManaging(false)
      }
    }, [quickAccess])
    const refreshCatalog = React.useCallback(async (reload = false) => {
      if (reload) captureCatalogFocus()
      await catalogSource.read({ reload })
    }, [catalogSource])
    React.useEffect(() => {
      const reset = () => {
        catalogSource.reset()
        setMenu(null)
        setManaging(false)
        setCapabilitiesOpen(false)
        setSettingsOpen(false)
      }
      const unsubscribe = subscribeReset(reset)
      return () => {
        unsubscribe()
        catalogSource.release()
      }
    }, [catalogSource])
    const toggleBinding = async entry => {
      if (!catalogReady || !quickAccess) return
      captureCatalogFocus()
      const next = await catalogSource.write(() => callUserBindings(entry.enabled ? 'disable' : 'enable', {
        id: entry.id, expectedRevision: catalog.revision,
      }))
      const saved = next?.entries.find(item => item.id === entry.id)
      if (saved) {
        toastSequence.current++
        setToast({ sequence: toastSequence.current, key: saved.enabled ? 'bindings.toggleEnabled' : 'bindings.toggleDisabled', params: { name: saved.name } })
      }
    }
    const cancelHoverOpen = React.useCallback(() => {
      if (hoverTimer.current === undefined) return
      clearTimeout(hoverTimer.current)
      hoverTimer.current = undefined
    }, [])
    React.useEffect(() => cancelHoverOpen, [cancelHoverOpen])
    const showMenu = mode => {
      cancelHoverOpen()
      if (!menuOpen) {
        setDisabledOpen(false)
        if (quickAccess) void refreshCatalog()
      }
      setMenu({ key: view.candidateKey, mode, step: 'root' })
    }
    // Touch has no hover: its tap reaches the same menu through the click path.
    const hoverOpen = menuOpen && menu.mode === 'hover'
    const intent = useHoverIntent(React, hoverOpen)
    const hoverMenu = event => {
      if (event.pointerType === 'touch') return
      const activate = () => showMenu('hover')
      if (intent.enter(event, activate) || menuOpen) return
      cancelHoverOpen()
      hoverTimer.current = setTimeout(() => {
        hoverTimer.current = undefined
        activate()
      }, HOVER_DWELL_MS)
    }
    const menuElement = () => menuBodyRef.current
    const captureCatalogFocus = () => {
      catalogFocus.current = menuElement()?.contains(document.activeElement) ? document.activeElement : null
    }
    const focusMenuItem = next => {
      next?.focus({ preventScroll: true })
      const scroll = menuElement()?.querySelector('.ptcPlusBindingMenuScroll')
      if (!scroll?.contains(next)) return
      const viewport = scroll.getBoundingClientRect()
      const item = next.getBoundingClientRect()
      // Reveal only inside the owned catalog. Browser focus scrolling can also
      // scroll the outer menu or transcript and move the fixed actions.
      const offset = item.height > scroll.clientHeight
        ? item.top + item.height / 2 - (viewport.top + viewport.height / 2)
        : item.top < viewport.top ? item.top - viewport.top
          : item.bottom > viewport.bottom ? item.bottom - viewport.bottom : 0
      scroll.scrollTop += offset
    }
    const menuAnchorRect = React.useCallback(() => {
      const anchor = anchorRef.current
      if (!anchor) return null
      const rect = anchor.getBoundingClientRect()
      const style = menuBodyRef.current?.style
      // Budget the whole menu, including its border and padding, between the
      // viewport inset (12px) and the gap above the trigger (4px).
      const space = `${Math.max(0, rect.top - 16)}px`
      if (style && style.getPropertyValue('--ptc-plus-menu-space') !== space) {
        style.setProperty('--ptc-plus-menu-space', space)
      }
      return rect
    }, [])
    React.useLayoutEffect(() => {
      if (!menuOpen || ComposerMenu === MenuFallback) return undefined
      let frame
      const measure = () => {
        menuAnchorRect()
        frame = requestAnimationFrame(measure)
      }
      measure()
      return () => cancelAnimationFrame(frame)
    }, [ComposerMenu, menuOpen, menuAnchorRect])
    const hideMenu = () => {
      const itemHasFocus = menuElement()?.contains(document.activeElement)
        || (catalogFocus.current !== null && document.activeElement === document.body)
      setMenu(null)
      if (itemHasFocus && anchorRef.current?.getClientRects().length) {
        anchorRef.current.querySelector('.ptcPlusAuthorButton')?.focus({ preventScroll: true })
      }
    }
    // Some browsers deliver pointerover on the next target without pointerout
    // on the old one. Reconcile those transitions while a hover menu is open.
    React.useLayoutEffect(() => {
      if (!hoverOpen) return
      const button = anchorRef.current?.querySelector('.ptcPlusAuthorButton')
      const body = menuElement()
      const surface = body?.closest('.ptcPlusBindingMenu') ?? body
      if (!button || !surface) return
      let inMenu = false
      const track = event => {
        if (event.pointerType !== 'mouse') return
        if (surface.contains(event.target) || button.contains(event.target)) {
          inMenu = surface.contains(event.target)
          intent.reset()
        } else if (inMenu) hideMenu()
        else if (!intent.crossing()) intent.leave(event, surface, hideMenu)
      }
      window.addEventListener('pointerover', track, true)
      return () => window.removeEventListener('pointerover', track, true)
    }, [hoverOpen])
    React.useEffect(() => {
      const observer = typeof IntersectionObserver === 'function'
        ? new IntersectionObserver(entries => review.reachable(entries.some(entry => entry.isIntersecting))) : undefined
      if (observer) observer.observe(anchorRef.current)
      else review.reachable(true)
      return () => { observer?.disconnect(); review.reachable(false) }
    }, [review])
    React.useEffect(() => {
      // Losing the input surface hides the dialog; it does not end the management
      // session. The draft lives in the controller above, so the same text returns
      // with the composer. Explicit close and feature disablement still end it.
      setMenu(null)
    }, [hasDraft, view.reachable, view.candidateKey])
    React.useLayoutEffect(() => {
      if (focused.current && document.activeElement === document.body) {
        focused.current = false
        const anchor = anchorRef.current
        const button = anchor?.querySelector('.ptcPlusAuthorButton')
        if (button?.getClientRects().length) button.focus({ preventScroll: true })
        else focusComposer(anchor)
      }
    }, [hasDraft, canAuthor, view.candidateKey])
    React.useLayoutEffect(() => {
      if (!menuOpen) { catalogFocus.current = null; return }
      if (catalogStatus === 'writing' || catalogStatus === 'loading') return
      const target = catalogFocus.current
      if (!target || (document.activeElement !== document.body && document.activeElement !== target)) return
      const root = menuElement()
      const bindingId = target.dataset.bindingId
      const currentRow = bindingId === undefined ? null
        : [...(root?.querySelectorAll('[data-binding-id]') ?? [])].find(row => row.dataset.bindingId === bindingId)
      const next = root?.contains(target) && !target.disabled ? target
        : currentRow ?? (bindingId !== undefined && catalog?.entries.some(entry => entry.id === bindingId && !entry.enabled)
          ? disabledGroupRef.current : null) ?? reloadItemRef.current ?? root?.querySelector('button:not(:disabled)')
      focusMenuItem(next)
    }, [catalogStatus, menuOpen])
    React.useLayoutEffect(() => {
      if (!menuOpen || menu.mode === 'hover') return
      // The public Menu commits its measured position before keyboard focus enters it.
      let cancelled = false
      queueMicrotask(() => {
        if (!cancelled && anchorRef.current?.getClientRects().length) focusMenuItem(menuElement()?.querySelector('button:not(:disabled)'))
      })
      return () => { cancelled = true }
    }, [menuOpen, menu?.mode, menu?.step])
    React.useLayoutEffect(() => {
      // The probe mounts in the same commit as this effect, so the answer comes
      // from Client output rather than from the props the plugin passed. A probe
      // that never mounted records nothing: the entry keeps rendering the region
      // instead of turning a missing container into a compatibility verdict.
      if (!probing) return
      const mounted = probeRef.current
      if (mounted !== null) menuChildren.record(readMenuChildrenProbe(mounted))
      setProbing(false)
    }, [probing, menuChildren])
    React.useEffect(() => {
      if (toast === null || isHostComponent(Toast)) return undefined
      const timer = setTimeout(() => setToast(null), 2_500)
      return () => clearTimeout(timer)
    }, [toast])
    const label = hasDraft ? t('bindings.reviewMenuLabel', { count: 1 })
      + (view.message ? ` · ${t('bindings.reviewAttention')}` : '') : t(quickAccess ? 'bindings.open' : 'settings.toolsMenu')
    const hint = t(hasDraft ? 'bindings.draftHint' : quickAccess ? 'bindings.openHint' : 'settings.toolsMenu')
    // Command shortcuts share the composer guard; submission remains the user's action.
    const prefillCommand = (value, allowed) => {
      hideMenu()
      if (!allowed) return
      if (typeof input?.draft === 'string' && input.draft.trim() !== '') {
        toastSequence.current += 1
        setToast({ sequence: toastSequence.current, text: t('bindings.composerBusy') })
        return
      }
      inputActions.setDraft(value)
    }
    const openAuthoring = () => prefillCommand('/binding new ', canAuthor)
    const openAuthoringEdit = entry => prefillCommand(`/binding edit ${entry.id} `, canAuthor)
    const starButton = h('button', {
      type: 'button', className: 'ptcPlusAuthorButton', 'aria-label': label,
      // Older UI-kit lines ship no Tooltip primitive; the native title carries the hint there.
      title: isHostComponent(Tooltip) || menuOpen || managing || settingsOpen ? undefined : hint,
      'aria-haspopup': 'menu', 'aria-expanded': menuOpen,
      onPointerEnter: hoverMenu,
      onPointerMove: intent.remember,
      onPointerLeave: event => {
        cancelHoverOpen()
        const surface = menuElement()?.closest('.ptcPlusBindingMenu') ?? menuElement()
        if (event.relatedTarget instanceof Node && surface?.contains(event.relatedTarget)) return
        intent.leave(event, surface, hideMenu)
      },
      onKeyDown: event => {
        if (['ArrowUp', 'ArrowDown'].includes(event.key)) { event.preventDefault(); showMenu('keyboard') }
      },
      onClick: () => {
        if (menuOpen && menu.mode !== 'hover') hideMenu()
        else showMenu('click')
      },
    }, isHostIconComponent(IconSparkle16)
      ? h(IconSparkle16, { size: 16, 'aria-hidden': true })
      : h('span', { className: 'ptcPlusAuthorButtonLabel', 'aria-hidden': true }, t('bindings.open')),
      hasDraft ? h('span', { className: 'ptcPlusDraftBadge', 'aria-hidden': true,
        'data-attention': view.message !== null }, '1') : null)
    // A write in flight keeps the list interactive. The source serializes writes
    // and drops a duplicate, while disabling rows would dim every row and add a
    // pending row for the duration of the request: both read as the popover
    // flickering when the user toggles an entry.
    const catalogRow = entry => ({ id: `global:${entry.id}`, bindingId: entry.id,
      disabled: catalog === null,
      label: h('span', { className: 'ptcPlusBindingQuickRow', 'data-enabled': entry.enabled },
        h('span', { className: 'ptcPlusBindingQuickName' }, h('strong', { title: entry.name }, entry.name),
          h('span', { className: 'ptcPlusBindingQuickState' }, t(entry.enabled ? 'bindings.enabled' : 'bindings.disabledEntry'))),
        h('span', { className: 'ptcPlusBindingQuickPurpose', title: entry.purpose }, entry.purpose)),
    })
    const enabledEntries = (catalog?.entries ?? []).filter(entry => entry.enabled)
    const disabledEntries = (catalog?.entries ?? []).filter(entry => !entry.enabled)
    const catalogItems = !quickAccess ? [] : [
      ...(catalog === null || catalog.entries.length === 0 ? [] : [
        { id: 'enabled-heading', type: 'label', text: t('bindings.quickEnabled', { count: enabledEntries.length }) },
        ...enabledEntries.map(catalogRow),
        ...(enabledEntries.length === 0 ? [{ id: 'no-enabled', type: 'label', text: t('bindings.quickNoEnabled') }] : []),
        ...(disabledEntries.length === 0 ? [] : [
          { id: 'disabled-group', label: h(React.Fragment, null,
            h('svg', { className: 'ptcPlusMenuGroupChevron', 'aria-hidden': true,
              width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none', 'data-expanded': disabledOpen },
            h('path', { d: 'm5 3 4 4-4 4', stroke: 'currentColor', strokeWidth: 1.5,
              strokeLinecap: 'round', strokeLinejoin: 'round' })),
            h('span', null, t('bindings.quickDisabled', { count: disabledEntries.length }))) },
          ...(disabledOpen ? disabledEntries.map(catalogRow) : []),
        ]),
      ]),
      ...(catalog !== null && catalog.entries.length === 0
        ? [{ id: 'empty', type: 'label', text: t('memory.globalEmpty') }] : []),
      ...(catalog === null && catalogStatus !== 'error'
        ? [{ id: 'pending', type: 'label', text: t(catalogStatus === 'writing' ? 'bindings.quickSaving' : 'bindings.quickLoading') }] : []),
      ...(catalogError === null ? [] : [{ id: 'error', type: 'label', text: t('bindings.failed', { error: catalogError }) }]),
    ]
    // Revision selection is a second step of the same flat Menu. The published Menu
    // disables its scroll viewport as soon as any top-level row has a submenu, so a
    // submenu here would lose the bounded, scrollable catalog this step needs.
    const editItems = [
      { id: 'edit-heading', type: 'label', text: t('bindings.quickEditHeading') },
      ...(catalog?.entries ?? []).map(entry => ({ ...catalogRow(entry), id: `edit:${entry.id}` })),
    ]
    const selectMenuItem = id => {
      if (!anchorRef.current?.getClientRects().length) return
      if (id === 'disabled-group') { setDisabledOpen(open => !open); return }
      if (id === 'edit') {
        setMenu(current => current === null ? current : { ...current, step: 'edit' })
        return
      }
      if (id === 'edit-back') {
        setMenu(current => current === null ? current : { ...current, step: 'root' })
        return
      }
      if (id.startsWith('edit:')) {
        const entry = catalog?.entries.find(entry => `edit:${entry.id}` === id)
        if (entry) openAuthoringEdit(entry)
        return
      }
      if (id.startsWith('global:')) {
        const entry = catalog?.entries.find(entry => `global:${entry.id}` === id)
        if (entry) void toggleBinding(entry)
        return
      }
      if (id === 'reload') { void refreshCatalog(true); return }
      if (id === 'settings') {
        hideMenu()
        setSettingsOpen(true)
        return
      }
      if (id === 'capabilities') { hideMenu(); setCapabilitiesOpen(true); return }
      if (id === 'refresh') { prefillCommand('/capabilities refresh', canRefresh); return }
      hideMenu()
      if (id === 'new') openAuthoring()
      else if (id === 'manage') {
        dialogReturnFocus.current = null
        setManaging(true)
      }
      else if (id === view.candidateKey) openBindingReview(review, view.candidate)
    }
    // One copy of each action label serves the grid the plugin renders itself,
    // in whichever carrier the installed Menu publishes for it.
    const actionPaths = {
      new: 'M8 3v10M3 8h10',
      edit: 'm10 3 3 3M3 13l3-.7 7-7a1.4 1.4 0 0 0-3-3l-7 7L3 13Z',
      refresh: 'M13 6a5 5 0 0 0-9-2L2 6m0-3v3h3M3 10a5 5 0 0 0 9 2l2-2m0 3v-3h-3',
      manage: 'M2 4h5l1.5 2H14v7H2V4Z',
      capabilities: 'M3 4h10M3 8h10M3 12h10M6 2v4M10 6v4M6 10v4',
      settings: 'M6 2h4l.5 2 1.5 1.5 2 .5v4l-2 .5-1.5 1.5-.5 2H6l-.5-2L4 10.5 2 10V6l2-.5L5.5 4 6 2ZM10 8a2 2 0 1 0-4 0 2 2 0 0 0 4 0Z',
      'edit-back': 'm7 3-5 5 5 5M2 8h12',
    }
    const actionCopy = (id, copy) => h(React.Fragment, null,
      h('svg', { className: 'ptcPlusMenuActionIcon', width: 16, height: 16, viewBox: '0 0 16 16',
        fill: 'none', 'aria-hidden': true }, h('path', { d: actionPaths[id], stroke: 'currentColor',
        strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' })), h('span', {
      className: 'ptcPlusBindingMenuAction',
      title: id === 'settings' ? settingsPath(t) : undefined,
    }, t(copy)))
    const actionButton = (id, copy) => h('button', {
      type: 'button', role: 'menuitem', className: 'ptcPlusMenuButton',
      disabled: id === 'refresh' && !canRefresh,
      title: id === 'settings' ? settingsPath(t) : t(copy),
      onClick: () => selectMenuItem(id),
    }, actionCopy(id, copy))
    const actionSections = [
      canAuthor ? h('div', { key: 'authoring', className: 'ptcPlusMenuAuthoring', role: 'group', 'aria-label': t('bindings.authorGroup') },
        h('div', { className: 'ptcPlusMenuGroupLabel' }, t('bindings.authorGroup')),
        h('div', { className: 'ptcPlusMenuActionGrid' },
          actionButton('new', 'bindings.authorNewDraft'),
          (catalog?.entries?.length ?? 0) > 0 ? actionButton('edit', 'bindings.authorEdit') : null)) : null,
      h('div', { key: 'utilities', className: 'ptcPlusMenuUtilities' },
        actionButton('refresh', 'capabilities.applySession'),
        quickAccess ? actionButton('manage', 'bindings.manage') : null,
        SessionCapabilityControls ? actionButton('capabilities', 'capabilities.quick.title') : null,
        actionButton('settings', 'settings.menuEntry')),
    ]
    const menuEntries = menu?.step === 'edit' ? editItems : [
      ...(hasDraft ? [{ id: 'draft-heading', type: 'label', text: t('bindings.quickDrafts') }, {
        id: view.candidateKey,
        label: h('span', { className: 'ptcPlusDraftMenuItem' },
          h('strong', null, view.candidate.entry.name), h('span', null, t(bindingReviewStatus(view)))),
      }, ...(quickAccess ? [{ id: 'draft-separator', type: 'separator' }] : [])] : []),
      ...catalogItems,
      ...(quickAccess && catalogError !== null ? [{ id: 'reload', label: t('bindings.reload') }] : []),
    ]
    const menuContent = h('div', { className: 'ptcPlusBindingMenuContent', ref: menuBodyRef,
      onPointerEnter: intent.reset,
      // A reopened menu can acquire foreground focus while an earlier write is
      // pending. Recovery follows the live menu, not the initiating operation.
      onFocusCapture: event => { catalogFocus.current = event.target },
      onBlurCapture: event => {
        if (!event.currentTarget.contains(event.relatedTarget)) catalogFocus.current = null
      },
    },
      h('div', { className: 'ptcPlusBindingMenuScroll' }, ...menuEntries.map(entry => entry.type === 'separator'
        ? h('div', { key: entry.id, role: 'separator', className: 'ptcPlusOwnedMenuSeparator' })
        : entry.type === 'label'
          ? h('div', { key: entry.id, className: 'ptcPlusMenuGroupLabel' }, entry.text)
          : h('button', {
            key: entry.id, type: 'button', role: 'menuitem',
            className: entry.id === 'disabled-group' ? 'ptcPlusOwnedMenuRow ptcPlusMenuDisclosure' : 'ptcPlusOwnedMenuRow',
            disabled: entry.disabled, 'data-binding-id': entry.bindingId,
            ref: entry.id === 'reload' ? reloadItemRef : entry.id === 'disabled-group' ? disabledGroupRef : undefined,
            'aria-expanded': entry.id === 'disabled-group' ? disabledOpen : undefined,
            onClick: () => selectMenuItem(entry.id),
          }, entry.label))),
      h('div', { className: 'ptcPlusMenuActions' }, menu?.step === 'edit'
        ? h('div', { className: 'ptcPlusMenuUtilities' }, actionButton('edit-back', 'bindings.back')) : actionSections))
    return h('span', {
      className: 'ptcPlusComposerBindingAnchor', tabIndex: -1,
      onFocusCapture: () => { focused.current = true }, onBlurCapture: () => { focused.current = false },
      'data-text': isHostIconComponent(IconSparkle16) ? undefined : true,
      ref: attachAnchor,
    },
      !pluginEnabled ? null : h(ComposerMenu, {
        className: 'ptcPlusAuthorButtonShell', open: menuOpen,
        anchor: isHostComponent(Tooltip)
          ? h(Tooltip, { label: hint, delayMs: 700, disabled: menuOpen || managing || settingsOpen }, starButton) : starButton,
        portal: true, side: 'top', dense: true,
        listClassName: 'ptcPlusBindingMenu',
        closeOnPointerLeave: hoverOpen,
        getAnchorRect: menuAnchorRect,
        // Ignore the host leave timer only while the mouse is crossing the gap.
        onClose: () => { if (!intent.crossing()) hideMenu() },
        items: [], children: menuContent,
        onSelect: selectMenuItem,
      }),
      // The probe mounts the host Menu's own `children` region inside a hidden
      // non-portal list and is dropped in the same commit as the effect that
      // reads it, so no Client ever paints it and the entry's own menu keeps the
      // only interactive surface.
      probing ? h('span', { className: 'ptcPlusMenuProbe', ref: probeRef, 'aria-hidden': 'true' },
        h(Menu, {
          open: true, items: [], anchor: h('span', null), onSelect: selectMenuItem, onClose: hideMenu,
          children: h('span', { className: MENU_CHILDREN_PROBE_SENTINEL }),
        })) : null,
      // Hiding the composer unmounts the dialog, not the controller: the draft survives.
      managing && quickAccess && view.reachable
        ? h(BindingsDialog, {
          controller: workbench, t, onClose: () => setManaging(false), returnFocusRef: dialogReturnFocus,
          getReturnFocus: () => anchorRef.current?.querySelector('.ptcPlusAuthorButton'),
        }) : null,
      SessionCapabilityControls && capabilitiesOpen && view.reachable
        ? h(SessionCapabilityControls, { sessionId, open: true, t,
          onClose: () => {
            setCapabilitiesOpen(false)
            queueMicrotask(() => anchorRef.current?.querySelector('.ptcPlusAuthorButton')
              ?.focus({ preventScroll: true }))
          } }) : null,
      settingsOpen && view.reachable
        ? h(PTCPlusSettingsDialog, {
          t, usePtcSettings, updateSetting, updateCapabilityConfiguration, callUserBindings,
          onClose: () => {
            setSettingsOpen(false)
            queueMicrotask(() => anchorRef.current?.querySelector('.ptcPlusAuthorButton')
              ?.focus({ preventScroll: true }))
          },
        }) : null,
      toast === null ? null : isHostComponent(Toast)
        ? h(Toast, {
          key: toast.sequence,
          text: toast.key ? t(toast.key, toast.params) : capabilityCommandText(t, toast.text),
          anchor: anchorRef.current,
          onDone: () => setToast(null),
        })
        : h('span', {
          key: toast.sequence, className: 'ptcPlusComposerNotice', role: 'status',
        }, toast.key ? t(toast.key, toast.params) : capabilityCommandText(t, toast.text)))
  }

  function BindingCandidateContent({ candidate, t, showName = true }) {
    const preferences = bindingModelPreferences(candidate.entry.modelContext)
    const contextTitle = React.useId()
    return h('div', { className: 'ptcPlusAuthoringDraft' },
      showName ? h('strong', null, candidate.entry.name) : null,
      h('span', { className: 'ptcPlusBindingMeta' }, `${candidate.entry.scope} - ${candidate.entry.symbols.join(', ')}`),
      candidate.entry.purpose ? h('p', { className: 'ptcPlusMessage' }, candidate.entry.purpose) : null,
      isHostComponent(CodeBlock)
        ? h(CodeBlock, { code: candidate.entry.source, lang: 'typescript', className: 'ptcPlusBindingCommandCode',
          copyLabel: t('tool.copy'), copiedLabel: t('tool.copied') })
        : h('pre', { className: 'ptcPlusBindingCommandSource' }, candidate.entry.source),
      h('section', { className: 'ptcPlusCandidateContext', 'aria-labelledby': contextTitle },
        h('h4', { id: contextTitle }, t('bindings.modelContext')),
        h('dl', null,
          h('div', { className: 'ptcPlusCandidateDeclaration' },
            h('dt', null, t('bindings.declaration')),
            h('dd', { 'data-included': preferences.includeDeclaration },
              preferences.includeDeclaration ? h(IconCheckOutline14, { size: 14, 'aria-hidden': true }) : null,
              t(preferences.includeDeclaration ? 'bindings.declarationIncluded' : 'bindings.declarationExcluded'))),
          h('div', { className: 'ptcPlusCandidatePrompt' },
            h('dt', null, t('bindings.instructions')),
            h('dd', { 'data-empty': preferences.instructions === '' },
              preferences.instructions || t('bindings.noInstructions'))))))
  }

  function focusComposer(anchor) {
    if (!anchor || anchor.getClientRects().length === 0) return
    anchor.focus({ preventScroll: true })
  }

  function openBindingReview(review, candidate = review.getSnapshot().candidate,
    visibility = 'enlarged') {
    if (!review.display(visibility, candidate)) return
    requestAnimationFrame(() => {
      const current = review.getSnapshot()
      if (review.isCurrentCandidate(candidate) && current.reachable && current.visibility === 'expanded'
        && review.panel?.getClientRects().length) {
        if (review.previewAvailable === false) focusBindingReviewAccess(review)
        else review.panel.focus({ preventScroll: true })
      }
    })
  }

  function focusBindingReviewAccess(review) {
    const anchor = review.access
    const button = anchor?.querySelector('button')
    if (button?.getClientRects().length) button.focus({ preventScroll: true })
    else focusComposer(anchor)
  }


  function BindingReviewDock({ sessionId, useProjection, t }) {
    const raw = useProjection('ptcPlusBindingDraft')
    const projection = React.useMemo(() => bindingDraftProjection(raw), [raw])
    const [review, view] = useBindingReview(sessionId)
    const focused = React.useRef(false)
    // The composer entry follows the dock; wait for its refs to attach in the same commit.
    React.useEffect(() => {
      if (view.visibility !== 'hidden') return
      if (view.action !== null && focused.current && document.activeElement === document.body) {
        focusBindingReviewAccess(review)
      }
      focused.current = false
    }, [review, view.visibility, view.action])
    React.useLayoutEffect(() => review.attach(), [review])
    React.useLayoutEffect(() => { review.sync(projection) }, [review, projection])
    const title = React.useId()
    const content = React.useId()
    const anchor = React.useRef(null)
    const layer = React.useRef(null)
    const [compact, setCompact] = React.useState(false)
    const enlarged = view.visibility === 'enlarged'
    const expanded = enlarged || view.visibility === 'expanded' && !compact
    // React 18 and 19 serialize inert differently. Let the DOM own its presence.
    const setPreviewInert = React.useCallback(element => {
      element?.toggleAttribute('inert', !expanded)
    }, [expanded])
    const candidateKey = view.candidateKey
    React.useLayoutEffect(() => {
      if (enlarged || !view.reachable || view.visibility === 'hidden' || view.candidate === null) return undefined
      let frame
      let previous
      // A dock can move when input or sibling cards grow without a scroll/resize.
      // Track only our own anchor while visible; no Host node owns this placement.
      const place = () => {
        const rect = anchor.current?.getBoundingClientRect()
        const surface = layer.current
        if (rect && surface) {
          const viewport = window.visualViewport
          const leftEdge = (viewport?.offsetLeft ?? 0) + 8
          const topEdge = (viewport?.offsetTop ?? 0) + 8
          const rightEdge = leftEdge + (viewport?.width ?? window.innerWidth) - 16
          const bottomEdge = topEdge + (viewport?.height ?? window.innerHeight) - 16
          const width = Math.min(rect.width, rightEdge - leftEdge)
          const left = Math.max(leftEdge, Math.min(rect.left, rightEdge - width))
          if (surface.style.width !== `${width}px`) surface.style.width = `${width}px`
          const panel = surface.querySelector('.ptcPlusBindingDock')
          const head = panel?.querySelector('.ptcPlusBindingDockHead')
          const actions = panel?.querySelector('.ptcPlusBindingDockActions')
          const body = panel?.querySelector('.ptcPlusBindingDockBody')
          const panelStyle = panel && getComputedStyle(panel)
          const border = (parseFloat(panelStyle?.borderTopWidth) || 0) + (parseFloat(panelStyle?.borderBottomWidth) || 0)
          const chrome = (head?.getBoundingClientRect().height ?? 0) + border
          const bottom = Math.max(topEdge, Math.min(Math.max(topEdge + chrome, rect.top - 8), rect.top, bottomEdge))
          const height = bottom - topEdge
          const geometry = [width, left, bottom, height, chrome].join(',')
          if (geometry !== previous) {
            previous = geometry
            surface.style.left = `${left}px`
            surface.style.bottom = `${window.innerHeight - bottom}px`
            surface.style.setProperty('--ptc-plus-review-space', `${height}px`)
          }
          if (rect.width > 0) {
            const available = surface.getBoundingClientRect().height >= chrome && bottom <= rect.top
            review.previewAvailable = available
            if (surface.dataset.available !== String(available)) {
              surface.dataset.available = String(available)
              if (available) {
                surface.removeAttribute('inert')
                surface.removeAttribute('aria-hidden')
              } else {
                surface.setAttribute('inert', '')
                surface.setAttribute('aria-hidden', 'true')
              }
            }
          }
          // CSS owns the viewport cap. Full chrome stays measurable in compact
          // mode so hiding it cannot make the layout classification oscillate.
          if (head && actions && body && rect.width > 0) {
            const minimumBody = parseFloat(getComputedStyle(body).minBlockSize)
            const required = chrome + actions.getBoundingClientRect().height + minimumBody
            setCompact(surface.getBoundingClientRect().height < required)
          }
        }
        frame = requestAnimationFrame(place)
      }
      place()
      return () => {
        cancelAnimationFrame(frame)
      }
    }, [candidateKey, enlarged, view.reachable, view.visibility, view.candidate === null])
    const close = () => {
      review.display('hidden')
      requestAnimationFrame(() => focusBindingReviewAccess(review))
    }
    const act = (operation, activate = false) => {
      // Keep focus in the review when pending state disables the clicked action.
      if (review.panel?.contains(document.activeElement)) review.panel.focus({ preventScroll: true })
      void review.act(operation, activate)
    }
    const restorePreview = () => openBindingReview(review, view.candidate, 'expanded')
    if (view.candidate === null || view.visibility === 'hidden') return null
    const panel = h('section', { key: candidateKey, className: 'ptcPlusBindingDock', 'aria-labelledby': title, tabIndex: -1,
      ref: element => { review.panel = element },
      onFocusCapture: () => { focused.current = true },
      onBlurCapture: event => {
        // Blink blurs the removed panel before layout effects; completion still owns that lost focus.
        if (event.relatedTarget || review.getSnapshot().action === null) focused.current = false
      },
      'aria-busy': view.busy, 'data-compact': !enlarged && compact },
      h('div', { className: 'ptcPlusBindingDockHead' },
        h(enlarged ? 'div' : 'button', { type: enlarged ? undefined : 'button', className: 'ptcPlusBindingDockToggle',
          'aria-label': enlarged ? undefined : t(expanded ? 'bindings.reviewCollapse' : 'bindings.reviewExpand'),
          'aria-expanded': enlarged ? undefined : expanded, 'aria-controls': expanded && !enlarged ? content : undefined,
          onClick: enlarged ? undefined : () => review.display(compact ? 'enlarged' : expanded ? 'collapsed' : 'expanded') },
          h('span', { className: 'ptcPlusBindingDockSymbol', 'aria-hidden': true }, '</>'),
          h('span', { className: 'ptcPlusBindingDockHeading' },
            h('strong', { id: title, title: view.candidate.entry.name }, view.candidate.entry.name),
            h('span', { role: 'status', title: t(bindingReviewStatus(view)) },
              `${t('bindings.reviewTitle')} · ${t(bindingReviewStatus(view))}`)),
          enlarged ? null : h('span', { className: 'ptcPlusBindingDockChevron', 'aria-hidden': true },
            h(IconChevronDownOutline14, { size: 16 }))),
        h('div', { className: 'ptcPlusBindingDockControls' },
          h(IconButton, { icon: enlarged ? RestoreIcon : EnlargeIcon,
            label: t(enlarged ? 'bindings.reviewRestore' : 'bindings.reviewEnlarge'),
            onClick: enlarged ? restorePreview : () => review.display('enlarged', view.candidate) }),
          h(IconButton, { icon: isHostIconComponent(IconCloseOutline16) ? IconCloseOutline16 : ReviewCloseIcon,
            label: t('bindings.reviewClose'), onClick: close }))),
      !enlarged && view.visibility !== 'expanded' ? null : h(React.Fragment, null,
        h('div', { className: 'ptcPlusBindingDockBody', id: content, tabIndex: 0,
          ref: setPreviewInert, 'aria-hidden': !expanded ? true : undefined,
          role: 'region', 'aria-label': t('bindings.source') },
          view.message === null ? null : h('p', { className: 'ptcPlusMessage ptcPlusDanger', role: 'status' }, t(view.message)),
          view.message === null ? null : h(ActionButton, { disabled: view.busy,
            onClick: () => review.reset() }, t('bindings.reviewRetry')),
          h(BindingCandidateContent, { candidate: view.candidate, t, showName: false })),
        h('div', { className: 'ptcPlusBindingDockActions',
          ref: setPreviewInert, 'aria-hidden': !expanded ? true : undefined },
          h(ActionButton, { className: 'ptcPlusBindingDockDiscard', 'data-kind': 'ghost',
            disabled: !view.writable || view.busy,
            onClick: () => act('discard-draft') }, t('bindings.draftDiscard')),
          h(ActionButton, { disabled: !view.writable || view.busy,
            onClick: () => act('save-draft', false) }, t('bindings.draftSave')),
          h(ActionButton, { 'data-kind': 'primary', disabled: !view.writable || view.busy,
            onClick: () => act('save-draft', true) }, t('bindings.draftSaveEnable')))))
    return h('div', { className: 'ptcPlusBindingDockAnchor', ref: anchor }, enlarged
      ? h(Modal, { open: view.reachable, title: `${view.candidate.entry.name} · ${t('bindings.reviewTitle')}`,
        headless: true, className: 'ptcPlusBindingReviewModal', onClose: restorePreview }, panel)
      : !view.reachable ? null : createPortal(h('div', { className: 'ptcPlusBindingPreviewLayer', ref: layer }, panel), document.body))
  }

  function BindingCommandCard({ node, sessionId, t, useProjection }) {
    const projection = bindingDraftProjection(useProjection?.('ptcPlusBindingDraft'))
    const [review, current] = useBindingReview(sessionId)
    const historical = projection?.history?.find(record => record.commandId === node.commandId)
    const matches = projection?.commandId === node.commandId
    const currentMatches = current.candidate?.commandId === node.commandId
    const candidate = historical?.candidate ?? (currentMatches ? current.candidate : null)
    const action = historical?.action ?? (currentMatches ? current.action : null)
    const phase = action?.state ?? (candidate !== null ? 'ready'
      : node.outcome?.kind === 'error' || (matches && projection.phase === 'failed') ? 'failed'
        : matches && projection.phase === 'pending' ? 'pending' : 'idle')
    const status = action != null ? bindingReviewStatus({ action })
      : phase === 'ready' ? 'bindings.commandGenerated'
        : phase === 'pending' ? 'bindings.commandPending'
          : phase === 'failed' ? 'bindings.commandFailed'
            : node.outcome === null ? 'bindings.commandAdmitting' : 'bindings.commandAccepted'
    const canOpen = matches && currentMatches && action == null && current.mounted && current.reachable
    return h('section', { className: 'ptcPlusBindingCommand', 'data-phase': phase,
      'aria-label': t('bindings.commandTitle') },
      h('div', { className: 'ptcPlusBindingCommandHeader' },
        h('strong', { className: 'ptcPlusBindingCommandTitle' }, t('bindings.commandTitle')),
        h('span', { className: 'ptcPlusBindingCommandState' },
          h('span', { className: 'ptcPlusBindingCommandStateDot', 'aria-hidden': true }), t(status))),
      h('pre', { className: 'ptcPlusBindingCommandRequirement' }, `/binding${node.args ?? ''}`),
      node.outcome?.kind !== 'error' ? null : h('p', { className: 'ptcPlusMessage ptcPlusDanger' },
        node.outcome.text ?? t('bindings.commandFailed')),
      canOpen ? h(ActionButton, { onClick: () => openBindingReview(review) }, t('bindings.reviewOpen')) : null,
      candidate === null ? null : h('details', { className: 'ptcPlusBindingSourceDetails' },
        h('summary', null, t('tool.source')), h(BindingCandidateContent, { candidate, t })))
  }

  return { BindingAuthorButton, BindingReviewDock, BindingCommandCard }
}
