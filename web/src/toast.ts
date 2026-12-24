export type Tone = 'danger' | 'attention' | 'success'
export type Toast = { id: number; tone: Tone; message: string }

export const MAX_SHOWN = 3

let toasts: Toast[] = []
let nextId = 1
const listeners = new Set<() => void>()

function set(next: Toast[]) {
  toasts = next
  for (const listener of listeners) listener()
}

export function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const getToasts = () => toasts

export function dismiss(id: number) {
  set(toasts.filter((t) => t.id !== id))
}

/** Shows `message` at the bottom of the window until it times out or is closed; a message already shown is not repeated. */
export function toast(message: string, tone: Tone = 'danger') {
  if (toasts.some((t) => t.message === message)) return
  set([...toasts, { id: nextId++, tone, message }].slice(-MAX_SHOWN))
}
