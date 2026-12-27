import { AlertIcon, CheckCircleIcon, XIcon } from '@primer/octicons-react'
import { useCallback, useEffect, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { dismiss, getToasts, MAX_SHOWN, subscribe, type Toast, type Tone } from './toast.ts'

const LIFETIME: Record<Tone, number> = { danger: 8000, attention: 6000, success: 6000 }
const GAP = 8
const PEEK = 14

/** Renders the toasts that `toast` shows, newest in front; hovering or focusing the stack spreads it out. Mount it once. */
export function Toaster() {
  const shown = useSyncExternalStore(subscribe, getToasts)
  const [expanded, setExpanded] = useState(false)
  const [heights, setHeights] = useState<Record<number, number>>({})
  const measure = useCallback((id: number, height: number) => {
    setHeights((hs) => (hs[id] === height ? hs : { ...hs, [id]: height }))
  }, [])

  const newestFirst = [...shown].reverse()
  const front = heights[newestFirst[0]?.id] ?? 0
  const offsets: number[] = []
  let total = 0
  for (const t of newestFirst) {
    offsets.push(total)
    total += (heights[t.id] ?? 0) + GAP
  }
  const open = expanded && shown.length > 1
  const stackHeight = shown.length === 0 ? 0 : open ? total - GAP : front + PEEK * (shown.length - 1)

  if (shown.length === 0 && expanded) setExpanded(false)

  return (
    <section
      className="toasts"
      aria-label="Notifications"
      style={{ height: stackHeight }}
      onMouseEnter={() => setExpanded(true)}
      onMouseLeave={() => setExpanded(false)}
      onFocus={() => setExpanded(true)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setExpanded(false)}
    >
      {newestFirst.map((t, index) => (
        <ToastItem
          key={t.id}
          item={t}
          index={index}
          offset={open ? offsets[index] : index * PEEK}
          clampTo={open || index === 0 ? undefined : front}
          paused={expanded}
          onHeight={measure}
        />
      ))}
    </section>
  )
}

type ToastItemProps = {
  item: Toast
  index: number
  offset: number
  /** Collapsed behind the front toast, the toast takes this height and hides its content. */
  clampTo: number | undefined
  paused: boolean
  onHeight: (id: number, height: number) => void
}

function ToastItem({ item, index, offset, clampTo, paused, onHeight }: ToastItemProps) {
  const [entered, setEntered] = useState(false)
  const [body, setBody] = useState<HTMLDivElement | null>(null)

  useEffect(() => {
    const frame = requestAnimationFrame(() => setEntered(true))
    return () => cancelAnimationFrame(frame)
  }, [])

  useEffect(() => {
    if (paused) return
    const timer = setTimeout(() => dismiss(item.id), LIFETIME[item.tone])
    return () => clearTimeout(timer)
  }, [paused, item])

  useEffect(() => {
    if (!body) return
    const observer = new ResizeObserver(() => onHeight(item.id, body.offsetHeight))
    observer.observe(body)
    return () => observer.disconnect()
  }, [body, item.id, onHeight])

  const scale = clampTo === undefined ? 1 : 1 - index * 0.05
  const style: CSSProperties = {
    zIndex: MAX_SHOWN - index,
    height: clampTo,
    transform: entered ? `translateY(${-offset}px) scale(${scale})` : 'translateY(100%)',
    opacity: entered ? 1 : 0,
  }

  return (
    <div
      className={`toast toast-${item.tone}`}
      data-hidden={clampTo !== undefined || undefined}
      role={item.tone === 'danger' ? 'alert' : 'status'}
      style={style}
    >
      <div className="toast-body" ref={setBody}>
        {item.tone === 'success' ? <CheckCircleIcon size={16} /> : <AlertIcon size={16} />}
        <span className="toast-message">{item.message}</span>
        <button className="toast-close" aria-label="Dismiss" onClick={() => dismiss(item.id)}>
          <XIcon size={16} />
        </button>
      </div>
    </div>
  )
}
