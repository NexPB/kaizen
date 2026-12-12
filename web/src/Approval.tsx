import type { Approval, ApprovalDetails, ApprovalKind, ChangedFile } from '@kaizen/server/types'
import { ChevronRightIcon, ShieldCheckIcon, ShieldIcon, ShieldXIcon } from '@primer/octicons-react'
import { useState, type ReactNode } from 'react'
import { api } from './api.ts'
import { toast } from './toast.ts'

/** How one kind of request reads: what it asks for, and its details. */
type Renderer<K extends ApprovalKind> = { subject: string; Details: (props: { details: ApprovalDetails[K] }) => ReactNode }

const RENDERERS: { [K in ApprovalKind]: Renderer<K> } = {
  'mise-config': { subject: 'mise config', Details: MiseConfigDetails },
}

type Props = { approval: Approval; reason: string | null; onDecided: (approval: Approval) => void }

/**
 * A request to approve content an action needs, with Approve and run and Decline while it is pending.
 * `reason` is the action's own message; `onDecided` gets the decided request, and runs the action again on approval.
 */
export function ApprovalRequest({ approval, reason, onDecided }: Props) {
  const [shown, setShown] = useState(approval)
  const [busy, setBusy] = useState(false)
  if (shown.id !== approval.id || (shown.status === 'pending' && approval.status !== 'pending')) setShown(approval)
  const renderer = RENDERERS[shown.kind] as Renderer<typeof shown.kind>

  async function decide(approved: boolean) {
    setBusy(true)
    try {
      const decided = await (approved ? api.approve(shown.id) : api.decline(shown.id))
      setShown(decided)
      onDecided(decided)
    } catch (e) {
      toast((e as Error).message)
    }
    setBusy(false)
  }

  const pending = shown.status === 'pending'
  return (
    <div className="box approval">
      <div className="box-header approval-header">
        {pending ? <ShieldIcon size={16} /> : shown.status === 'approved' ? <ShieldCheckIcon size={16} /> : <ShieldXIcon size={16} />}
        <span>
          {pending && `The ${renderer.subject} needs your approval`}
          {shown.status === 'approved' && `You approved this ${renderer.subject}`}
          {shown.status === 'declined' && `You declined this ${renderer.subject}`}
        </span>
        {shown.status === 'approved' && <span className="label label-success">Approved</span>}
        {shown.status === 'declined' && <span className="label">Declined</span>}
      </div>
      {pending && reason && <p className="approval-reason">{reason}.</p>}
      <renderer.Details details={shown.details} />
      {pending ? (
        <div className="approval-actions">
          <button className="btn btn-sm" disabled={busy} onClick={() => decide(false)}>
            Decline
          </button>
          <button
            className="btn btn-sm"
            disabled={busy}
            title="Trust exactly this content on this pull request, and run again"
            onClick={() => decide(true)}
          >
            <ShieldCheckIcon size={16} />
            Approve and run
          </button>
        </div>
      ) : (
        shown.status === 'declined' && (
          <p className="approval-reason">Nothing ran. Running it again asks again.</p>
        )
      )}
    </div>
  )
}

function MiseConfigDetails({ details }: { details: ApprovalDetails['mise-config'] }) {
  return (
    <>
      <p className="approval-reason">
        mise runs the scripts and commands that <code>[env] _.source</code>, <code>exec</code> templates and{' '}
        <code>[hooks]</code> name, as you. These files differ from <span className="ref">{details.baseRef}</span>:
      </p>
      {details.files.map((f) => (
        <ChangedFileDiff key={f.path} file={f} />
      ))}
    </>
  )
}

const STATUS_LABEL: Record<ChangedFile['status'], string> = { added: 'Added', deleted: 'Deleted', modified: 'Modified' }

function ChangedFileDiff({ file }: { file: ChangedFile }) {
  return (
    <details className="approval-file" open>
      <summary>
        <ChevronRightIcon size={16} className="steps-chevron" />
        <code>{file.path}</code>
        <span className="label">{STATUS_LABEL[file.status]}</span>
      </summary>
      <pre className="approval-diff">
        {file.patch
          .replace(/\n$/, '')
          .split('\n')
          .map((line, i) => (
            <span key={i} className={`approval-line ${lineClass(line)}`}>
              {line}
              {'\n'}
            </span>
          ))}
      </pre>
    </details>
  )
}

function lineClass(line: string): string {
  if (line.startsWith('@@')) return 'approval-line-hunk'
  if (line.startsWith('+')) return 'approval-line-add'
  if (line.startsWith('-')) return 'approval-line-del'
  return ''
}
