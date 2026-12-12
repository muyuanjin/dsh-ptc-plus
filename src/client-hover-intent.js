// A mouse can cross several independent React roots on the way to a portal.
// Only the currently crossed trigger may take over when the trajectory ends.
let crossing = null

function toward(start, x, y, rect, placement) {
  // Interpolate the two sides of the triangle at the current depth.
  const slice = (a, b, u, v, edge, low, high) => {
    const depth = (u - a) / (edge - a)
    return depth >= 0 && depth <= 1
      && v >= b + (low - b) * depth && v <= b + (high - b) * depth
  }
  // Above a right-opening preview's top-left corner, its left edge still faces the trigger.
  if (placement !== 'right' && (start.y < rect.top || start.y > rect.bottom)) {
    return slice(start.y, start.x, y, x, start.y < rect.top ? rect.top : rect.bottom, rect.left, rect.right)
  }
  if (start.x < rect.left || start.x > rect.right) {
    return slice(start.x, start.y, x, y, start.x < rect.left ? rect.left : rect.right, rect.top, rect.bottom)
  }
  return false
}

export function useHoverIntent(React, open) {
  const owner = React.useRef(null)
  const remember = event => {
    if (event.pointerType === 'mouse') owner.current = { x: event.clientX, y: event.clientY }
  }
  const reset = () => {
    if (crossing?.owner === owner) crossing.stop()
    if (crossing?.next?.owner === owner) crossing.next = null
  }
  React.useLayoutEffect(() => reset, [open])

  function enter(event, activate) {
    remember(event)
    if (event.pointerType !== 'mouse' || !crossing) return false
    if (crossing.owner === owner) {
      crossing.stop()
      return false
    }
    crossing.next = { owner, activate }
    return true
  }

  function leave(event, surface, dismiss) {
    reset()
    const start = owner.current
    owner.current = null
    if (!open || !surface || !start || event.pointerType !== 'mouse') return false
    const rect = surface.getBoundingClientRect()
    if (!rect.width || !rect.height) return false
    let timer
    let last
    const stop = () => {
      clearTimeout(timer)
      crossing = null
      window.removeEventListener('pointermove', move, true)
      window.removeEventListener('pointerdown', cancel, true)
      window.removeEventListener('blur', cancel)
      window.removeEventListener('keydown', cancel, true)
    }
    const cancel = () => { stop(); dismiss() }
    const switchHover = () => {
      const next = crossing.next
      cancel()
      next?.activate()
    }
    const move = ({ pointerType, clientX: x, clientY: y }) => {
      if (pointerType !== 'mouse' || (last?.x === x && last.y === y)) return
      const bounds = surface.getBoundingClientRect()
      clearTimeout(timer)
      // Passive previews do not receive pointerenter. Keep their pixels protected.
      if (x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom) {
        last = { x, y, arrived: true }
        return
      }
      if (last?.arrived || !toward(start, x, y, bounds, surface.dataset.placement)) {
        switchHover()
        return
      }
      last = { x, y }
      timer = setTimeout(switchHover, 300)
    }
    crossing = { owner, stop, next: null }
    window.addEventListener('pointermove', move, true)
    window.addEventListener('pointerdown', cancel, true)
    window.addEventListener('blur', cancel)
    window.addEventListener('keydown', cancel, true)
    // React dispatches the destination's enter after the source's leave.
    const point = { pointerType: 'mouse', clientX: event.clientX, clientY: event.clientY }
    timer = setTimeout(() => move(point), 0)
    return true
  }
  return { enter, remember, leave, reset, crossing: () => crossing?.owner === owner }
}
