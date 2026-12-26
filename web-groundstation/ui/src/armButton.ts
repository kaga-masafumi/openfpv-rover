import { useCallback, useRef, useState } from 'react'

export const armButtons = [
  'A', 'B', 'X', 'Y', 'LB', 'RB', 'LT', 'RT', 'Back', 'START',
  '左スティック押込', '右スティック押込', '十字キー ↑', '十字キー ↓', '十字キー ←', '十字キー →',
]
const preference = 'openfpv-arm-button'
const holdMs = 600

function readButton() {
  try {
    const saved = localStorage.getItem(preference)
    if (saved === '-1') return -1
    if (saved && armButtons[Number(saved)]) return Number(saved)
  } catch { /* Storage can be disabled. */ }
  return armButtons.indexOf('START')
}

export function useArmButton() {
  const [button, setButton] = useState(readButton)
  const [progress, setProgress] = useState(0)
  const selected = useRef(button)
  const latch = useRef<{ index: number; id: string; last: number; since?: number } | null>(null)

  const reset = useCallback(() => {
    if (latch.current?.since != null) setProgress(0)
    latch.current = null
  }, [])

  function choose(index: number) {
    reset()
    selected.current = index
    setButton(index)
    try { localStorage.setItem(preference, String(index)) } catch { /* Keep tab preference. */ }
  }

  // Sample on control ticks. Only a release seen while eligible permits a new hold.
  const sample = useCallback((pad: Gamepad, eligible: boolean) => {
    const key = pad.buttons?.[selected.current]
    const now = performance.now()
    const state = latch.current
    if (!eligible || !key) {
      reset()
      return false
    }
    if (!key.pressed && key.value < 0.1) {
      if (state?.since != null) setProgress(0)
      latch.current = { index: pad.index, id: pad.id, last: now }
      return false
    }
    if (!state || state.index !== pad.index || state.id !== pad.id || now - state.last > 150) {
      reset()
      return false
    }
    state.last = now
    if (!key.pressed) {
      if (state.since != null) reset()
      return false
    }
    state.since ??= now
    const elapsed = now - state.since
    if (elapsed >= holdMs) {
      reset()
      return true
    }
    setProgress(Math.floor(elapsed / holdMs * 100))
    return false
  }, [reset])

  // The press that requested ARM must be released before it can stop.
  const stopReady = useRef(false)
  const stopPressed = useCallback((pad: Gamepad, active: boolean) => {
    const key = pad.buttons?.[selected.current]
    if (!active || !key) stopReady.current = false
    else if (!key.pressed && key.value < 0.1) stopReady.current = true
    else if (key.pressed && stopReady.current) {
      stopReady.current = false
      return true
    }
    return false
  }, [])

  return { button, choose, progress, reset, sample, stopPressed }
}
