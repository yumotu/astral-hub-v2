import { useEffect, useRef } from 'react'

interface UseEdgeSwipeOptions {
  onSwipeRightFromLeftEdge: () => void
  onSwipeLeftFromRightEdge: () => void
  onToggleLeftShortcut?: () => void
  onToggleRightShortcut?: () => void
  edgeThreshold?: number
  side?: string
  minDistance?: number
}

export function useEdgeSwipe({
  onSwipeRightFromLeftEdge,
  onSwipeLeftFromRightEdge,
  onToggleLeftShortcut,
  onToggleRightShortcut,
  edgeThreshold = 36,
  side,
  minDistance = 48,
}: UseEdgeSwipeOptions) {
  const startX = useRef<number | null>(null)
  const startY = useRef<number | null>(null)
  const containerWidth = useRef<number>(0)

  const onTouchStart = (e: React.TouchEvent<HTMLElement>) => {
    startX.current = null
    if (
      e.touches.length !== 1 ||
      (e.target as Element).closest(
        'button,input,textarea,select,pre,.xterm,[contenteditable]',
      )
    )
      return
    const touch = e.touches[0]
    if (touch.clientX < 18 || innerWidth - touch.clientX < 18) return
    const rect = e.currentTarget.getBoundingClientRect()
    startX.current = touch.clientX - rect.left
    startY.current = touch.clientY - rect.top
    containerWidth.current = rect.width
  }

  const onTouchEnd = (e: React.TouchEvent<HTMLElement>) => {
    if (startX.current === null || startY.current === null) return
    const touch = e.changedTouches[0]
    const rect = e.currentTarget.getBoundingClientRect()
    const dx = touch.clientX - rect.left - startX.current
    const dy = Math.abs(touch.clientY - rect.top - startY.current)

    if (!getSelection()?.toString() && dy < 60 && Math.abs(dx) > dy) {
      if (
        (side === 'right' || startX.current <= edgeThreshold + 18) &&
        dx >= minDistance
      ) {
        onSwipeRightFromLeftEdge()
      } else if (
        (side === 'left' ||
          containerWidth.current - startX.current <= edgeThreshold + 18) &&
        dx <= -minDistance
      ) {
        onSwipeLeftFromRightEdge()
      }
    }
    startX.current = null
    startY.current = null
  }

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName
      if (
        e.isComposing ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        e.shiftKey ||
        e.repeat ||
        document.querySelector('dialog[open]') ||
        (e.target as HTMLElement)?.isContentEditable ||
        ['SELECT', 'INPUT', 'TEXTAREA'].includes(tag ?? '')
      )
        return
      if (e.key === 's' || e.key === 'S') {
        onToggleLeftShortcut?.()
      } else if (e.key === 't' || e.key === 'T') {
        onToggleRightShortcut?.()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onToggleLeftShortcut, onToggleRightShortcut])

  return { onTouchStart, onTouchEnd }
}
