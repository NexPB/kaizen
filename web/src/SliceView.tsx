import type { CheckStep, FileDiff, NewReviewComment, RunEvent, SliceDetail, SliceEvent, SliceStatus } from '@kaizen/server/types'
import {
  AlertIcon,
  CheckCircleIcon,
  ContainerIcon,
  DotFillIcon,
  GitPullRequestDraftIcon,
  HubotIcon,
  LinkExternalIcon,
  PersonIcon,
  QuestionIcon,
  StopIcon,
  TerminalIcon,
  ToolsIcon,
  TrashIcon,
  XCircleIcon,
  type Icon,
} from '@primer/octicons-react'
import { useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { api } from './api.ts'
import type { Crumb } from './App.tsx'
import { CheckStepRow } from './Checks.tsx'
import { FilesChanged } from './FilesChanged.tsx'
import { Markdown } from './Markdown.tsx'
import { askToNotify, notify } from './notify.ts'
import { TimelineItem } from './Rounds.tsx'
import { Steps } from './Steps.tsx'
import { CONNECTING, type TerminalState } from './terminal.ts'
import { TerminalMirror } from './TerminalMirror.tsx'
import { toast } from './toast.ts'

const STATUS: Record<SliceStatus, { label: string; Icon: Icon; className: string }> = {
  running: { label: 'Agent working', Icon: DotFillIcon, className: 'icon-attention' },
  asking: { label: 'Waiting for your answer', Icon: QuestionIcon, className: 'icon-attention' },
  ready: { label: 'Ready for your review', Icon: CheckCircleIcon, className: 'icon-success' },
  failed: { label: 'Stopped', Icon: XCircleIcon, className: 'icon-danger' },
  terminal: { label: 'With you in a terminal', Icon: TerminalIcon, className: 'icon-attention' },
  opened: { label: 'Pull request opened', Icon: GitPullRequestDraftIcon, className: 'icon-muted' },
  discarded: { label: 'Discarded', Icon: TrashIcon, className: 'icon-muted' },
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
  const [busy, setBusy] = useState<'reply' | 'terminal' | 'handback' | 'open' | 'discard' | 'stop' | null>(null)
  const [discarding, setDiscarding] = useState(false)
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

  const discardButtons = discarding ? (
    <>
      <span>Discard the slice and its commits?</span>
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
      <button className={`btn${size} btn-primary`} disabled={busy !== null} title="Close the terminal; the agent sums up the slice and the checks run" onClick={handBack}>
        {busy === 'handback' ? 'Handing back…' : 'Hand back'}
      </button>
    </>
  )
  const lost = terminal.connection === 'closed' || terminal.connection === 'failed'
  const settled = slice.status === 'asking' || slice.status === 'ready' || slice.status === 'failed'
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
          <span className="slice-status">
            <StatusIcon size={16} className={className} />
            <strong>{label}</strong>
          </span>
          <span>
            <span className="ref">{slice.branch}</span> into <span className="ref">{slice.baseRef}</span>
          </span>
          {running && (
            <span className="slice-actions-end">
              <button className="btn btn-sm" disabled={busy !== null} title="Stop the agent and open its session in a Rex tab" onClick={inTerminal}>
                <TerminalIcon size={16} />
                {busy === 'terminal' ? 'Opening…' : 'Continue in terminal'}
              </button>
              <button className="btn btn-sm" disabled={busy !== null} onClick={() => act('stop', () => api.stopSlice(id))}>
                <StopIcon size={16} />
                {busy === 'stop' ? 'Stopping…' : 'Stop'}
              </button>
            </span>
          )}
          {slice.prId !== null && <a href={`#/prs/${slice.prId}`}>Show the pull request</a>}
        </div>
      </header>

      <div className="timeline slice-timeline">
        <Timeline events={slice.events} running={running} />
      </div>

      {slice.error && (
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
      {settled && slice.testsChanged.length > 0 && (
        <div className="flash flash-attention">
          <AlertIcon size={16} />
          <span className="flash-message">
            The slice changed tests that guard your app. Check that each change is right, and not a way to pass:
          </span>
          <ul className="flash-list">{slice.testsChanged.map((path) => <li key={path}>{path}</li>)}</ul>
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
      {settled && (
        <div className="slice-reply">
          <textarea
            className="form-control"
            aria-label="Reply to the agent"
            placeholder={slice.status === 'asking' ? 'Answer the agent' : 'Ask the agent for a change, or comment on lines below'}
            value={reply}
            onChange={(e) => setReply(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && reply.trim() && !busy) void send()
            }}
          />
          <div className="slice-actions">
            {discardButtons}
            <span className="slice-actions-end">
              <button className="btn" disabled={busy !== null} title="Open the agent's session in a Rex tab" onClick={inTerminal}>
                <TerminalIcon size={16} />
                {busy === 'terminal' ? 'Opening…' : 'Continue in terminal'}
              </button>
              <button
                className={`btn${slice.status === 'asking' ? ' btn-primary' : ''}`}
                disabled={busy !== null || !reply.trim()}
                onClick={send}
              >
                {busy === 'reply' ? 'Sending…' : 'Send to agent'}
              </button>
              {changed && slice.status !== 'asking' && (
                <button
                  className={`btn${slice.status === 'ready' ? ' btn-primary' : ''}`}
                  disabled={busy !== null}
                  title={`Push ${slice.branch} and open a draft pull request`}
                  onClick={openPullRequest}
                >
                  {busy === 'open' ? 'Opening…' : 'Open draft pull request'}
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

type Group =
  | { kind: 'setup' | 'agent'; seq: number; events: SliceEvent[] }
  | { kind: 'user'; seq: number; text: string }
  | { kind: 'terminal'; seq: number; text: string }
  | { kind: 'checks'; seq: number; steps: CheckStep[] }

/** Joins events that follow each other into one timeline entry: setup steps, an agent's turn, or one run of the checks. */
function toGroups(events: SliceEvent[]): Group[] {
  const groups: Group[] = []
  for (const event of events) {
    const last = groups.at(-1)
    if (event.kind === 'user' || event.kind === 'terminal') {
      groups.push({ kind: event.kind, seq: event.seq, text: event.text })
    } else if (event.kind === 'check') {
      const step: CheckStep = JSON.parse(event.text)
      if (last?.kind !== 'checks') groups.push({ kind: 'checks', seq: event.seq, steps: [step] })
      else if (last.steps.at(-1)!.name === step.name) last.steps[last.steps.length - 1] = step
      else last.steps.push(step)
    } else {
      const kind = event.kind === 'setup' ? 'setup' : 'agent'
      if (last?.kind === kind) last.events.push(event)
      else groups.push({ kind, seq: event.seq, events: [event] })
    }
  }
  return groups
}

function Timeline({ events, running }: { events: SliceEvent[]; running: boolean }) {
  const groups = toGroups(events)
  return groups.map((group, i) => {
    const live = running && i === groups.length - 1
    if (group.kind === 'setup') {
      return (
        <TimelineItem key={group.seq} icon={<ToolsIcon size={16} />}>
          <div>{live ? `${group.events.at(-1)!.text}…` : 'Kaizen prepared the worktree'}</div>
        </TimelineItem>
      )
    }
    if (group.kind === 'user') {
      return (
        <TimelineItem key={group.seq} icon={<PersonIcon size={16} />}>
          <div><strong>You</strong> replied</div>
          <div className="markdown"><Markdown>{group.text}</Markdown></div>
        </TimelineItem>
      )
    }
    if (group.kind === 'terminal') {
      return (
        <TimelineItem key={group.seq} icon={<TerminalIcon size={16} />}>
          <div>{group.text}</div>
        </TimelineItem>
      )
    }
    if (group.kind === 'checks') {
      const failed = group.steps.find((s) => s.status === 'failed')
      const line = live ? 'Running the checks' : failed ? `The ${failed.name} check failed` : 'The checks ran'
      return (
        <TimelineItem key={group.seq} icon={<ContainerIcon size={16} />}>
          <div>{line}</div>
          <div className="steps">
            <ol className="checks">{group.steps.map((s) => <CheckStepRow key={s.name} step={s} />)}</ol>
          </div>
        </TimelineItem>
      )
    }
    const steps = group.events as RunEvent[]
    const refused = new Set(steps.filter((e) => e.kind === 'refused').map((e) => e.text))
    return (
      <TimelineItem key={group.seq} icon={<HubotIcon size={16} />}>
        <div><strong>Agent</strong> {live ? 'is working' : 'worked on the slice'}</div>
        <Steps events={steps.filter((e) => e.kind !== 'refused')} refused={refused} live={live} />
      </TimelineItem>
    )
  })
}
