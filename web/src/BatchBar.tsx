import { HubotIcon } from '@primer/octicons-react'
import { useState } from 'react'
import { toast } from './toast.ts'

/**
 * Floats at the bottom of the window while `count` items are picked, to add them all to the next round.
 * `onAdd(true)` also sends the round; `sendBlocker` says why it cannot be sent now.
 */
type Props = {
  count: number
  noun: [singular: string, plural: string]
  sendBlocker: string | undefined
  onAdd: (send: boolean) => Promise<void>
  onClear: () => void
}

export function BatchBar({ count, noun, sendBlocker, onAdd, onClear }: Props) {
  const [busy, setBusy] = useState<'add' | 'send' | null>(null)
  if (count === 0) return null

  async function add(send: boolean) {
    setBusy(send ? 'send' : 'add')
    try {
      await onAdd(send)
    } catch (e) {
      toast((e as Error).message)
    }
    setBusy(null)
  }

  return (
    <div className="batch-bar" role="region" aria-label="Picked items">
      <span>
        <strong>{count}</strong> {count === 1 ? noun[0] : noun[1]} picked
      </span>
      <button className="btn btn-invisible btn-sm" disabled={busy !== null} onClick={onClear}>Clear</button>
      <button className="btn btn-sm batch-bar-add" disabled={busy !== null} onClick={() => add(false)}>
        {busy === 'add' ? 'Adding…' : `Add ${count} to next round`}
      </button>
      <button
        className="btn btn-sm btn-primary"
        disabled={busy !== null || !!sendBlocker}
        title={sendBlocker}
        onClick={() => add(true)}
      >
        <HubotIcon size={16} />
        {busy === 'send' ? 'Sending…' : `Add ${count} and send`}
      </button>
    </div>
  )
}
