import type { Approval, ApprovalDetails, ApprovalKind, ChangedFile } from '@kaizen/server/types'
import { ChevronRightIcon, ShieldCheckIcon, ShieldIcon, ShieldXIcon } from '@primer/octicons-react'
import { useState, type ReactNode } from 'react'
import { api } from './api.ts'
import { toast } from './toast.ts'

/** How one kind of request reads: what it asks for, and its details. */
type Renderer<K extends ApprovalKind> = { subject: string; Details: (props: { details: ApprovalDetails[K] }) => ReactNode }

const RENDERERS: { [K in ApprovalKind]: Renderer<K> } = {
  'mise-config': { subject: 'mise config', Details: MiseConfigDetails },
  author: { subject: 'head commit', Details: AuthorDetails },
}

type Props = { approval: Approval; reason: string | null; runs?: boolean; onDecided: (approval: Approval) => void }

/**
 * A request to approve content an action needs, with Approve and run and Decline while it is pending.
 * `reason` is the action's own message; `onDecided` gets the decided request, and runs the action again on approval.
 * With `runs` false, approving leaves the action to wait on other requests, and the buttons drop "and run".
 */
export function ApprovalRequest({ approval, reason, runs = true, onDecided }: Props) {
  const [shown, setShown] = useState(approval)
  const [busy, setBusy] = useState(false)
  if (shown.id !== approval.id || (shown.status === 'pending' && approval.status !== 'pending')) setShown(approval)
  const renderer = RENDERERS[shown.kind] as Renderer<typeof shown.kind>

  async function decide(call: (id: number) => Promise<Approval>) {
    setBusy(true)
    try {
      const decided = await call(shown.id)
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
          <button className="btn btn-sm" disabled={busy} onClick={() => decide(api.decline)}>
            Decline
          </button>
          {shown.kind === 'author' && (
            <button
              className="btn btn-sm"
              disabled={busy}
              title={`Run every pull request ${shown.details.author} opens in this repository without asking${runs ? ', and run again' : ''}`}
              onClick={() => decide(api.trust)}
            >
              Trust {shown.details.author}
              {runs && ' and run'}
            </button>
          )}
          <button
            className="btn btn-sm"
            disabled={busy}
            title={`Trust exactly this content on this pull request${runs ? ', and run again' : ''}`}
            onClick={() => decide(api.approve)}
          >
            <ShieldCheckIcon size={16} />
            {runs ? 'Approve and run' : 'Approve'}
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

export function MiseConfigDetails({ details }: { details: ApprovalDetails['mise-config'] }) {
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

const OPEN_LINES = 40

function AuthorDetails({ details }: { details: ApprovalDetails['author'] }) {
  const { since, commits, committers, files } = details
  return (
    <>
      <p className="approval-reason">
        {commits} {commits === 1 ? 'commit' : 'commits'}
        {committers.length > 0 && ` by ${committers.join(', ')}`}
        {since?.approved && (
          <>
            {' '}since <code>{since.sha.slice(0, 7)}</code>, the head you approved last
          </>
        )}
        {since && !since.approved && (
          <>
            {' '}since <span className="ref">{details.baseRef}</span>
          </>
        )}
        .
      </p>
      <p className="approval-reason">
        Changes to the files that tell Claude Code, git hooks, mise and build or test tools what code to run:
      </p>
      {files.length === 0 && <p className="approval-reason">No changes to these files.</p>}
      {files.map((f) => (
        <ChangedFileDiff key={f.path} file={f} omitted={f.omitted} open={f.patch.split('\n').length <= OPEN_LINES} />
      ))}
    </>
  )
}

const STATUS_LABEL: Record<ChangedFile['status'], string> = { added: 'Added', deleted: 'Deleted', modified: 'Modified' }

function ChangedFileDiff({ file, omitted = 0, open = true }: { file: ChangedFile; omitted?: number; open?: boolean }) {
  return (
    <details className="approval-file" open={open}>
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
        {omitted > 0 && <span className="approval-line approval-line-hunk">… {omitted} more lines not shown</span>}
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
