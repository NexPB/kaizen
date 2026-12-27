import type { CheckStep, RunEvent, SliceDetail, SliceEvent, SliceStatus } from '@kaizen/server/types'
import {
  CheckCircleFillIcon,
  ChevronRightIcon,
  DotFillIcon,
  HistoryIcon,
  HubotIcon,
  PersonIcon,
  TerminalIcon,
  ToolsIcon,
  XCircleFillIcon,
} from '@primer/octicons-react'
import type { ReactNode } from 'react'
import { CheckStepRow } from './Checks.tsx'
import { Markdown } from './Markdown.tsx'
import { TimelineItem } from './Rounds.tsx'
import { Steps, summarize } from './Steps.tsx'
import { duration } from './time.ts'

type Turn = { kind: 'agent'; seq: number; from: string; to: string; events: RunEvent[]; checks: CheckStep[]; fixes: string | null }
type Visit = { kind: 'terminal'; seq: number; from: string; to: string | null; text: string; times: number }
type Note<Kind> = { kind: Kind; seq: number; text: string; at: string }
type Entry = Turn | Visit | Note<'setup'> | Note<'user'>

/** Joins a slice's events into entries: one per turn of the agent with the checks of its commits, per reply, and per visit to the terminal. */
function toEntries(events: SliceEvent[]): Entry[] {
  const entries: Entry[] = []
  const startTurn = (event: SliceEvent): Turn => {
    const before = entries.at(-1)
    if (before?.kind === 'setup') entries.pop()
    const failed = before?.kind === 'agent' ? failedCheck(before) : undefined
    const from = before?.kind === 'setup' ? before.at : event.at
    const turn: Turn = { kind: 'agent', seq: event.seq, from, to: event.at, events: [], checks: [], fixes: failed?.name ?? null }
    entries.push(turn)
    return turn
  }
  for (const event of events) {
    const last = entries.at(-1)
    if (event.kind === 'setup') {
      if (last?.kind === 'setup') entries.pop()
      entries.push({ kind: 'setup', seq: event.seq, text: event.text, at: event.at })
    } else if (event.kind === 'user') {
      entries.push({ kind: 'user', seq: event.seq, text: event.text, at: event.at })
    } else if (event.kind === 'terminal') {
      if (last?.kind !== 'terminal' || last.to !== null) {
        entries.push({ kind: 'terminal', seq: event.seq, from: event.at, to: null, text: event.text, times: 1 })
        continue
      }
      last.to = event.at
      last.text = event.text
      const visit = entries.at(-2)
      if (visit?.kind === 'terminal') {
        // Nothing ran between the two, so the earlier visit changed nothing.
        last.times += visit.times
        entries.splice(-2, 1)
      }
    } else if (event.kind === 'check') {
      const step: CheckStep = JSON.parse(event.text)
      const again = last?.kind === 'agent' && step.status === 'running' && last.checks.some((s) => s.name === step.name)
      const turn = last?.kind === 'agent' && !again ? last : startTurn(event)
      const others = turn.checks.filter((s) => s.name !== step.name)
      turn.checks = [...others, step]
    } else {
      const turn = last?.kind === 'agent' && last.checks.length === 0 ? last : startTurn(event)
      turn.events.push(event as RunEvent)
      turn.to = event.at
    }
  }
  return entries
}

function failedCheck(turn: Turn): CheckStep | undefined {
  return turn.checks.find((s) => s.status === 'failed')
}

function checksLine({ checks }: Turn): string {
  const failed = checks.find((s) => s.status === 'failed')
  if (failed) return `The ${failed.name} check failed`
  const running = checks.find((s) => s.status === 'running')
  const passed = checks.filter((s) => s.status === 'passed').length
  if (running) return `Running ${running.name}${passed > 0 ? `, ${passed} passed` : ''}`
  return `${passed} ${passed === 1 ? 'check' : 'checks'} passed`
}

function visitLine({ from, to, text, times }: Visit, changed: boolean): string {
  if (to === null) return 'You are working in a terminal'
  if (!changed) return `You opened a terminal${times === 1 ? '' : ` ${times} times`} and changed nothing`
  return `${text} after ${duration(from, to)} in a terminal`
}

function lastTurn(entries: Entry[]): Turn | undefined {
  return entries.findLast((e) => e.kind === 'agent')
}

function isCheckError(slice: SliceDetail, failed: CheckStep | undefined): boolean {
  return slice.status === 'failed' && failed !== undefined && (slice.error?.startsWith(`The ${failed.name} check`) ?? false)
}

/** Whether the slice's error is a failed check, which `SliceHistory` shows itself. */
export function stoppedByCheck(slice: SliceDetail): boolean {
  const turn = lastTurn(toEntries(slice.events))
  return isCheckError(slice, turn && failedCheck(turn))
}

/** Where the slice stands, in a few words, and the button that opens its history. */
export function SliceStanding({ slice, open, onToggle }: { slice: SliceDetail; open: boolean; onToggle: () => void }) {
  const { icon, text } = standing(slice, toEntries(slice.events))
  return (
    <>
      <span className="slice-standing" role="status" title={text}>
        {icon}
        <span>{text}</span>
      </span>
      <button className="btn btn-sm" aria-expanded={open} onClick={onToggle}>
        <HistoryIcon size={16} />
        History
      </button>
    </>
  )
}

/** The slice's timeline while `open`, and the check that stopped the slice, with its output. */
export function SliceHistory({ slice, open }: { slice: SliceDetail; open: boolean }) {
  const entries = toEntries(slice.events)
  const turn = lastTurn(entries)
  const failed = turn && failedCheck(turn)
  return (
    <>
      {open && (
        <div className="timeline slice-timeline">
          {entries.map((entry, i) => (
            <HistoryEntry key={entry.seq} entry={entry} last={i === entries.length - 1} status={slice.status} />
          ))}
        </div>
      )}
      {failed && isCheckError(slice, failed) && (
        <div className="steps slice-failed-check">
          <ol className="checks"><CheckStepRow step={failed} /></ol>
        </div>
      )}
    </>
  )
}

function standing(slice: SliceDetail, entries: Entry[]): { icon: ReactNode; text: string } {
  const last = entries.at(-1)
  const turn = lastTurn(entries)
  if (slice.status === 'running') {
    const icon = <DotFillIcon size={16} className="icon-attention" />
    if (last?.kind === 'setup') return { icon, text: `${last.text}…` }
    if (last?.kind === 'agent') return { icon, text: last.checks.length > 0 ? checksLine(last) : summarize(last.events.filter((e) => e.kind !== 'refused')) }
    return { icon, text: 'Starting the agent…' }
  }
  if (last?.kind === 'terminal' && last.to === null) return { icon: <TerminalIcon size={16} className="icon-muted" />, text: visitLine(last, true) }
  if (turn && failedCheck(turn)) return { icon: <XCircleFillIcon size={16} className="icon-danger" />, text: checksLine(turn) }
  if (turn && turn.checks.length > 0 && turn.checks.every((s) => s.status === 'passed')) {
    return { icon: <CheckCircleFillIcon size={16} className="icon-success" />, text: checksLine(turn) }
  }
  if (turn) return { icon: <HubotIcon size={16} className="icon-muted" />, text: `Agent worked for ${duration(turn.from, turn.to)}` }
  return { icon: <ToolsIcon size={16} className="icon-muted" />, text: 'The agent has not started' }
}

function HistoryEntry({ entry, last, status }: { entry: Entry; last: boolean; status: SliceStatus }) {
  const live = last && status === 'running'
  if (entry.kind === 'setup') {
    // Setup that led to a turn says nothing more.
    if (!last) return null
    return (
      <TimelineItem icon={<ToolsIcon size={16} />}>
        <div>{entry.text}{live && '…'}</div>
      </TimelineItem>
    )
  }
  if (entry.kind === 'user') {
    return (
      <TimelineItem icon={<PersonIcon size={16} />}>
        <div><strong>You</strong> replied</div>
        <div className="markdown"><Markdown>{entry.text}</Markdown></div>
      </TimelineItem>
    )
  }
  if (entry.kind === 'terminal') {
    return (
      <TimelineItem icon={<TerminalIcon size={16} />}>
        <div>{visitLine(entry, !last || live || status === 'failed')}</div>
      </TimelineItem>
    )
  }
  const working = live && entry.checks.length === 0
  const refused = new Set(entry.events.filter((e) => e.kind === 'refused').map((e) => e.text))
  const steps = entry.events.filter((e) => e.kind !== 'refused')
  const on = entry.fixes ? ` on the failed ${entry.fixes} check` : ''
  return (
    <TimelineItem icon={<HubotIcon size={16} />}>
      <div><strong>Agent</strong> {working ? `is working${on}` : `worked${on} for ${duration(entry.from, entry.to)}`}</div>
      {steps.length > 0 && <Steps key={String(working)} events={steps} refused={refused} live={working} />}
      {entry.checks.length > 0 && (
        <details className="steps">
          <summary>
            <ChevronRightIcon size={16} className="steps-chevron" />
            {checksLine(entry)}
          </summary>
          <ol className="checks">{entry.checks.map((s) => <CheckStepRow key={s.name} step={s} />)}</ol>
        </details>
      )}
    </TimelineItem>
  )
}
