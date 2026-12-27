import type { FileDiff, NewReviewComment, SliceDetail, SliceStatus } from '@kaizen/server/types'
import {
  AlertIcon,
  CheckCircleIcon,
  DotFillIcon,
  GitPullRequestDraftIcon,
  LinkExternalIcon,
  QuestionIcon,
  ShieldCheckIcon,
  ShieldIcon,
  StopIcon,
  TerminalIcon,
  TrashIcon,
  XCircleIcon,
  type Icon,
} from '@primer/octicons-react'
import { useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { api } from './api.ts'
import { MiseConfigDetails } from './Approval.tsx'
import type { Crumb } from './App.tsx'
import { FilesChanged } from './FilesChanged.tsx'
import { Markdown } from './Markdown.tsx'
import { askToNotify, notify } from './notify.ts'
import { PullRequestStateIcon, stateOf } from './PullRequestState.tsx'
import { SliceHistory, SliceStanding, stoppedByCheck } from './SliceHistory.tsx'
import { CONNECTING, type TerminalState } from './terminal.ts'
import { TerminalMirror } from './TerminalMirror.tsx'
import { toast } from './toast.ts'
import { useTerminalProblem } from './useTerminalProblem.ts'

const STATUS: Record<SliceStatus, { label: string; Icon: Icon; className: string }> = {
  running: { label: 'Agent working', Icon: DotFillIcon, className: 'icon-attention' },
  asking: { label: 'Waiting for your answer', Icon: QuestionIcon, className: 'icon-attention' },
  ready: { label: 'Ready for your review', Icon: CheckCircleIcon, className: 'icon-success' },
  failed: { label: 'Stopped', Icon: XCircleIcon, className: 'icon-danger' },
  terminal: { label: 'With you in a terminal', Icon: TerminalIcon, className: 'icon-attention' },
  opened: { label: 'Pull request opened', Icon: GitPullRequestDraftIcon, className: 'icon-muted' },
  discarded: { label: 'Discarded', Icon: TrashIcon, className: 'icon-muted' },
}

const PR_LABEL = {
  draft: 'Draft pull request open',
  open: 'Pull request open',
  merged: 'Pull request merged',
  closed: 'Pull request closed',
}

const noop = async () => {}

function programLine({ connection, program }: TerminalState): string {
  if (connection === 'closed') return 'The terminal closed'
  if (connection === 'failed') return 'Kaizen cannot show the terminal'
  if (program?.state === 'blocked') return program.waitsFor === 'permission' ? 'Claude Code needs your permission' : 'Claude Code waits for your answer'
  if (program?.state === 'working') return 'Claude Code is working'
  return program ? 'Claude Code waits for your next message' : 'Claude Code is open in the terminal'
}

/** A slice an agent works on before it has a pull request: its log, its changes, and what the reviewer can do next. */
export function SliceView({ id, terminalOpen, headerEnd, onCrumbs }: {
  id: number
  /** Shows the terminal over the page while the slice is open in one. */
  terminalOpen: boolean
  /** The end of the app header, for the slice's own controls. */
  headerEnd: HTMLElement | null
  onCrumbs: (crumbs: Crumb[]) => void
}) {
  const [slice, setSlice] = useState<SliceDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [files, setFiles] = useState<{ sha: string; list: FileDiff[] } | null>(null)
  const [reply, setReply] = useState('')
  const [busy, setBusy] = useState<'reply' | 'terminal' | 'handback' | 'open' | 'discard' | 'stop' | 'approve' | null>(null)
  const [discarding, setDiscarding] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const terminalProblem = useTerminalProblem()
  const [terminal, setTerminal] = useState(CONNECTING)
  const onTerminal = useCallback((change: Partial<TerminalState>) => setTerminal((state) => ({ ...state, ...change })), [])

  const load = useCallback(() => api.getSlice(id).then(setSlice, (e: Error) => setError(e.message)), [id])
  useEffect(() => {
    void load()
  }, [load])

  const running = slice?.status === 'running'
  useEffect(() => {
    if (!running) return
    let current = true
    let timer: ReturnType<typeof setTimeout>
    const poll = () =>
      api.getSlice(id).then(
        (next) => {
          if (!current) return
          setSlice(next)
          if (next.status === 'running') timer = setTimeout(poll, 2000)
          else notify(`Slice ${next.number}: ${next.name}`, STATUS[next.status].label, `#/slices/${id}`)
        },
        () => {
          if (current) timer = setTimeout(poll, 2000)
        },
      )
    timer = setTimeout(poll, 2000)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [id, running])

  const opened = slice?.status === 'opened'
  const hasPr = slice != null && slice.pr !== null
  const merged = slice?.pr?.state === 'MERGED'
  // Another window, or a page left before its request ended, can move the slice on; GitHub, its pull request.
  useEffect(() => {
    if (running || merged) return
    let current = true
    const onFocus = () => void api.getSlice(id, hasPr).then((next) => current && setSlice(next), () => {})
    if (hasPr) onFocus()
    addEventListener('focus', onFocus)
    return () => {
      current = false
      removeEventListener('focus', onFocus)
    }
  }, [id, running, hasPr, merged])

  const inTerminalNow = slice?.status === 'terminal'
  const open = inTerminalNow && terminalOpen
  useEffect(() => {
    if (!inTerminalNow) return
    const onKey = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.code !== 'Backquote') return
      event.preventDefault()
      event.stopPropagation()
      location.hash = open ? `#/slices/${id}` : `#/slices/${id}/terminal`
    }
    // Before xterm.js, which would type it.
    addEventListener('keydown', onKey, true)
    return () => removeEventListener('keydown', onKey, true)
  }, [id, inTerminalNow, open])

  const { repo, name, number } = slice ?? {}
  useEffect(() => {
    if (!name) return
    onCrumbs([{ label: `${repo} slice ${number}` }])
    document.title = `${name} · Slice ${number} · Kaizen`
  }, [repo, name, number, onCrumbs])

  const changed = slice?.endSha && slice.endSha !== slice.startSha && !running ? slice.endSha : null
  useEffect(() => {
    if (!changed) return
    let current = true
    api.getSliceFiles(id).then(
      (list) => current && setFiles({ sha: changed, list }),
      (e: Error) => current && toast(e.message),
    )
    return () => {
      current = false
    }
  }, [id, changed])

  if (error) {
    return (
      <p className="flash flash-danger">
        <AlertIcon size={16} />
        <span className="flash-message">{error} <a href="#/plans">Back to plans</a></span>
      </p>
    )
  }
  if (!slice) return <div className="skeleton skeleton-file" aria-busy="true" aria-label="Loading the slice" />

  async function act(kind: NonNullable<typeof busy>, call: () => Promise<unknown>) {
    setBusy(kind)
    try {
      await call()
    } catch (e) {
      toast((e as Error).message)
    }
    setBusy(null)
  }

  const send = () =>
    act('reply', async () => {
      askToNotify()
      await api.replyToSlice(id, reply.trim())
      setReply('')
      await load()
    })
  const inTerminal = () =>
    act('terminal', async () => {
      setTerminal(CONNECTING)
      await api.continueInTerminal(id)
      await load()
      location.hash = `#/slices/${id}/terminal`
    })
  const showInRex = () =>
    act('terminal', async () => {
      if (open) await api.sizeSliceTerminal(id, null).catch(noop)
      await api.continueInTerminal(id)
      await load()
    })
  const handBack = () =>
    act('handback', async () => {
      askToNotify()
      await api.handBackSlice(id)
      await load()
      if (terminalOpen) location.replace(`#/slices/${id}`)
    })
  const openPullRequest = () =>
    act('open', async () => {
      const pr = await api.openSlicePullRequest(id)
      location.hash = `#/prs/${pr.id}`
      toast(hasPr ? `The new commits are in pull request #${pr.number}` : `Draft pull request #${pr.number} is open on GitHub`, 'success')
    })
  const approve = (digest: string) =>
    act('approve', async () => {
      askToNotify()
      await api.approveSliceMise(id, digest)
      await load()
    })
  const discard = () =>
    act('discard', async () => {
      await api.discardSlice(id)
      location.hash = '#/plans'
    })

  // A slice has no pull request to keep comments on, so one on its diff joins the reply.
  async function quoteLines({ path, side, line, startLine, body }: NewReviewComment) {
    const lines = line === null ? '' : startLine === null ? `:${line}` : `:${startLine}-${line}`
    const at = `${path}${lines}${side === 'old' && line !== null ? ' (before the change)' : ''}`
    setReply((text) => `${text.trim() ? `${text.trimEnd()}\n\n` : ''}${at}\n${body}`)
    toast('Added to your reply to the agent', 'attention')
  }

  const started = slice.events.some((e) => e.kind === 'tool' || e.kind === 'text')
  const terminalRefusal = terminalProblem ?? (started ? null : 'The agent has not started on this slice yet')
  const discardButtons = slice.pr?.state === 'OPEN' ? null : discarding ? (
    <>
      <span>{hasPr ? 'Discard the changes that no commit holds?' : 'Discard the slice and its commits?'}</span>
      <button className="btn" disabled={busy !== null} onClick={() => setDiscarding(false)}>Cancel</button>
      <button className="btn btn-danger" disabled={busy !== null} onClick={discard} autoFocus>
        {busy === 'discard' ? 'Discarding…' : 'Discard slice'}
      </button>
    </>
  ) : (
    <button className="btn btn-danger" disabled={busy !== null} onClick={() => setDiscarding(true)}>Discard</button>
  )

  const { label, Icon: StatusIcon, className } = STATUS[slice.status]
  const terminalActions = (size: string) => (
    <>
      <button className={`btn${size}`} disabled={busy !== null} title="Bring the terminal's Rex tab to the front" onClick={showInRex}>
        <LinkExternalIcon size={16} />
        {busy === 'terminal' ? 'Opening…' : 'Show in Rex'}
      </button>
      <button className={`btn${size} btn-primary`} disabled={busy !== null} title="Close the terminal; if anything changed, the agent sums up the slice and the checks run" onClick={handBack}>
        {busy === 'handback' ? 'Handing back…' : 'Hand back'}
      </button>
    </>
  )
  const lost = terminal.connection === 'closed' || terminal.connection === 'failed'
  const settled = slice.status === 'asking' || slice.status === 'ready' || slice.status === 'failed'
  const canReply = settled || (opened && slice.pr?.state === 'OPEN')
  const toPush = changed && settled && slice.status !== 'asking' && slice.pr?.headSha !== changed
  return (
    <>
    {inTerminalNow && headerEnd && createPortal(
      <>
        {open && terminalActions(' btn-sm')}
        <nav className="segments" aria-label="Slice view">
          <a href={`#/slices/${id}`} aria-current={open ? undefined : 'page'} title="Ctrl+` switches">Slice</a>
          <a
            href={`#/slices/${id}/terminal`}
            aria-current={open ? 'page' : undefined}
            title="Ctrl+` switches"
            style={open ? { background: terminal.background, color: terminal.foreground } : undefined}
          >
            <TerminalIcon size={16} />
            Terminal
          </a>
        </nav>
      </>,
      headerEnd,
    )}
    {inTerminalNow && (
      <div className="slice-terminal" inert={!open} style={{ background: terminal.background, color: terminal.foreground }}>
        <TerminalMirror key={slice.updatedAt} sliceId={id} open={open} onState={onTerminal} />
        {lost && (
          <div className="slice-terminal-lost" role="status">
            <p>{programLine(terminal)}.</p>
            <button className="btn" disabled={busy !== null} onClick={inTerminal}>
              {busy === 'terminal' ? 'Opening…' : 'Open it again'}
            </button>
          </div>
        )}
      </div>
    )}
    <section inert={open}>
      <header className="pr-header">
        <h1 className="pr-title">
          {slice.name} <span className="pr-number">Slice {slice.number}</span>
        </h1>
        <div className="pr-meta">
          {opened && slice.pr ? (
            <a className="slice-status" href={`#/prs/${slice.pr.id}`} title={`Show pull request #${slice.pr.number}`}>
              <PullRequestStateIcon pr={slice.pr} />
              <strong>{PR_LABEL[stateOf(slice.pr)]}</strong>
            </a>
          ) : (
            <span className="slice-status">
              <StatusIcon size={16} className={className} />
              <strong>{label}</strong>
            </span>
          )}
          <span>
            <span className="ref">{slice.branch}</span> into <span className="ref">{slice.baseRef}</span>
          </span>
          {!opened && slice.pr && <a href={`#/prs/${slice.pr.id}`}>#{slice.pr.number}</a>}
          <span className="slice-actions-end">
            <SliceStanding slice={slice} open={historyOpen} onToggle={() => setHistoryOpen(!historyOpen)} />
            {running && (
              <>
                <button className="btn btn-sm" disabled={busy !== null || terminalRefusal !== null} title={terminalRefusal ?? 'Stop the agent and open its session in a Rex tab'} onClick={inTerminal}>
                  <TerminalIcon size={16} />
                  {busy === 'terminal' ? 'Opening…' : 'Continue in terminal'}
                </button>
                <button className="btn btn-sm" disabled={busy !== null} onClick={() => act('stop', () => api.stopSlice(id))}>
                  <StopIcon size={16} />
                  {busy === 'stop' ? 'Stopping…' : 'Stop'}
                </button>
              </>
            )}
          </span>
        </div>
      </header>

      <SliceHistory slice={slice} open={historyOpen} />

      {slice.error && !stoppedByCheck(slice) && !(canReply && slice.mise) && (
        <p className="flash flash-danger">
          <AlertIcon size={16} />
          <span className="flash-message slice-error">{slice.error}</span>
        </p>
      )}
      {!running && slice.status !== 'terminal' && slice.summary && (
        <article className="comment comment-agent slice-summary">
          <header className="comment-header">
            <div className="comment-meta">
              <strong>{slice.status === 'asking' ? 'The agent needs your answer' : (slice.title ?? 'Agent')}</strong>
            </div>
          </header>
          <div className="comment-body markdown"><Markdown>{slice.summary}</Markdown></div>
        </article>
      )}
      {canReply && slice.mise && (
        <div className="box approval slice-approval">
          <div className="box-header approval-header">
            <ShieldIcon size={16} />
            <span>The mise config needs your approval before the agent goes on</span>
          </div>
          <MiseConfigDetails details={slice.mise.details} />
          <div className="approval-actions">
            <button className="btn btn-sm" disabled={busy !== null} title="Trust exactly this content in this slice; a reply that waited for it goes to the agent" onClick={() => approve(slice.mise!.digest)}>
              <ShieldCheckIcon size={16} />
              {busy === 'approve' ? 'Approving…' : 'Approve'}
            </button>
          </div>
        </div>
      )}
      {settled && slice.testsChanged.length > 0 && (
        <div className="flash flash-attention">
          <AlertIcon size={16} />
          <span className="flash-message">
            The slice changed tests that guard your app. Check that each change is right, and not a way to pass:
          </span>
          <ul className="flash-list">{slice.testsChanged.map((path) => <li key={path}>{path}</li>)}</ul>
        </div>
      )}
      {settled && slice.packages.length > 0 && (
        <div className="flash flash-attention">
          <AlertIcon size={16} />
          <span className="flash-message">The slice changed packages. Check that you want each one:</span>
          <ul className="flash-list">
            {slice.packages.map(({ name, from, to }) => (
              <li key={name}>{name} {from === null ? `${to} (new)` : to === null ? `${from} (removed)` : `${from} to ${to}`}</li>
            ))}
          </ul>
        </div>
      )}
      {slice.status === 'terminal' && (
        <div className="slice-reply">
          <a className="terminal-strip" href={`#/slices/${id}/terminal`} style={{ background: terminal.background, color: terminal.foreground }}>
            <span className="terminal-strip-text" role="status">
              <strong>{programLine(terminal)}</strong>
              {!lost && terminal.program?.message && <code>{terminal.program.message}</code>}
            </span>
            <span className="terminal-strip-go">
              <TerminalIcon size={16} />
              Go to the terminal
            </span>
          </a>
          <div className="slice-actions">
            {discardButtons}
            <span className="slice-actions-end">
              {terminalActions('')}
            </span>
          </div>
        </div>
      )}
      {canReply && (
        <div className="slice-reply">
          <textarea
            className="form-control"
            aria-label="Reply to the agent"
            placeholder={slice.status === 'asking' ? 'Answer the agent' : opened ? 'Ask the agent for a change to its pull request' : 'Ask the agent for a change, or comment on lines below'}
            value={reply}
            onChange={(e) => setReply(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && reply.trim() && !busy && !slice.mise) void send()
            }}
          />
          <div className="slice-actions">
            {discardButtons}
            <span className="slice-actions-end">
              <button className="btn" disabled={busy !== null || slice.mise !== null || terminalRefusal !== null} title={terminalRefusal ?? (slice.mise ? 'Approve the mise config first' : "Open the agent's session in a Rex tab")} onClick={inTerminal}>
                <TerminalIcon size={16} />
                {busy === 'terminal' ? 'Opening…' : 'Continue in terminal'}
              </button>
              <button
                className={`btn${slice.status === 'asking' ? ' btn-primary' : ''}`}
                disabled={busy !== null || !reply.trim() || slice.mise !== null}
                title={slice.mise ? 'Approve the mise config first' : undefined}
                onClick={send}
              >
                {busy === 'reply' ? 'Sending…' : 'Send to agent'}
              </button>
              {toPush && (
                <button
                  className={`btn${slice.status === 'ready' ? ' btn-primary' : ''}`}
                  disabled={busy !== null}
                  title={hasPr ? `Push the new commits to ${slice.branch}` : `Push ${slice.branch} and open a draft pull request`}
                  onClick={openPullRequest}
                >
                  {hasPr ? (busy === 'open' ? 'Pushing…' : 'Push to pull request') : busy === 'open' ? 'Opening…' : 'Open draft pull request'}
                </button>
              )}
            </span>
          </div>
        </div>
      )}
      {settled && changed && files?.sha === changed && (
        <FilesChanged
          files={files.list}
          runId={null}
          comments={[]}
          roundOf={() => 0}
          focusComment={null}
          viewed={[]}
          onAdd={quoteLines}
          onDelete={noop}
          onEdit={noop}
          onOpen={(path, line) => api.openSliceInEditor(id, path, line)}
        />
      )}
    </section>
    </>
  )
}
