import type { AgentRun, AgentRunDetail, ReviewComment } from '@kaizen/server/types'
import { ChevronRightIcon, CommentIcon, FileDiffIcon, GitCommitIcon, HubotIcon, IterationsIcon } from '@primer/octicons-react'
import { useEffect, useState, type ReactNode } from 'react'
import { api } from './api.ts'
import { CommentBox } from './Comment.tsx'
import { Text } from './Text.tsx'
import { duration, timeAgo } from './time.ts'

type Props = {
  prId: number
  runs: AgentRun[]
  comments: ReviewComment[]
  roundOf: (runId: number) => number
  onDelete: (id: number) => void
  onRunFinished: () => void
}

export function Rounds({ prId, runs, comments, roundOf, onDelete, onRunFinished }: Props) {
  const ascending = [...runs].reverse()
  const byRun = Map.groupBy(comments, (c) => c.runId ?? 0)
  const pending = byRun.get(0) ?? []

  return (
    <section className="rounds">
      {ascending.map((run) => (
        <Round
          key={run.id}
          number={roundOf(run.id)}
          run={run}
          comments={byRun.get(run.id) ?? []}
          onFinished={onRunFinished}
        />
      ))}
      <PendingRound
        prId={prId}
        number={ascending.length + 1}
        comments={pending}
        onDelete={onDelete}
      />
    </section>
  )
}

function TimelineItem({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="timeline-item">
      <span className="timeline-badge">{icon}</span>
      <div className="timeline-body">{children}</div>
    </div>
  )
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

type RoundProps = {
  number: number
  run: AgentRun
  comments: ReviewComment[]
  onFinished: () => void
}

function Round({ number, run, comments, onFinished }: RoundProps) {
  const detail = useRunDetail(run, onFinished)
  const shown = detail ?? { ...run, events: [] }
  const steps = shown.events.filter((e) => e.kind === 'tool' || e.text !== shown.result)
  const changed = shown.startSha && shown.endSha && shown.startSha !== shown.endSha

  return (
    <div className="round">
      <div className="round-head">
        <span className="round-badge"><IterationsIcon size={16} /></span>
        <h2 className="round-title">Round {number}</h2>
        <span className="round-summary">
          {plural(comments.length, 'comment')} · sent {timeAgo(run.startedAt)}
        </span>
      </div>
      <div className="timeline">
        {comments.map((c) => (
          <TimelineItem key={c.id} icon={<CommentIcon size={16} />}>
            <CommentBox comment={c} showLocation />
          </TimelineItem>
        ))}
        <TimelineItem icon={<HubotIcon size={16} />}>
          <div className="timeline-line">
            <strong>Agent</strong>
            <span>
              {shown.status === 'running' && `is working${shown.startSha ? ` from ${shown.startSha.slice(0, 7)}` : ''}`}
              {shown.status === 'succeeded' && `worked for ${duration(shown.startedAt, shown.finishedAt!)}`}
              {shown.status === 'failed' && 'run failed'}
            </span>
            <RunStatus status={shown.status} />
          </div>
          {shown.error && (
            <p className="flash flash-danger">
              <span className="flash-message">
                {shown.error}. The comments went back to pending, so you can send them again.
              </span>
            </p>
          )}
          {steps.length > 0 && (
            <details className="steps" open={shown.status === 'running'}>
              <summary>
                <ChevronRightIcon size={16} className="steps-chevron" />
                {plural(steps.length, 'step')}
              </summary>
              <ol>
                {steps.map((e) => (
                  <li key={e.seq} className={`step step-${e.kind}`}>{e.text}</li>
                ))}
              </ol>
            </details>
          )}
          {shown.result && (
            <article className="comment comment-agent">
              <header className="comment-header">
                <div className="comment-meta"><strong>Agent</strong> summarised the round</div>
              </header>
              <p className="comment-body"><Text>{shown.result}</Text></p>
            </article>
          )}
        </TimelineItem>
        {shown.status !== 'running' && (
          <TimelineItem icon={<GitCommitIcon size={16} />}>
            {changed ? (
              <div className="timeline-line">
                <span>Commits</span>
                <code>{shown.startSha!.slice(0, 7)}..{shown.endSha!.slice(0, 7)}</code>
                <span className="label label-attention">Not pushed</span>
              </div>
            ) : (
              <span>No new commits.</span>
            )}
          </TimelineItem>
        )}
      </div>
    </div>
  )
}

function RunStatus({ status }: { status: AgentRun['status'] }) {
  if (status === 'running') return <span className="label label-accent">Running</span>
  if (status === 'succeeded') return <span className="label label-success">Done</span>
  return <span className="label label-danger">Failed</span>
}

function useRunDetail(run: AgentRun, onFinished: () => void): AgentRunDetail | null {
  const [detail, setDetail] = useState<AgentRunDetail | null>(null)

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      const next = await api.getRun(run.id)
      if (cancelled) return
      setDetail(next)
      if (next.status === 'running') timer = setTimeout(load, 1500)
      else if (run.status === 'running') onFinished()
    }
    load()
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [run.id, run.status, onFinished])

  return detail
}

type PendingRoundProps = {
  prId: number
  number: number
  comments: ReviewComment[]
  onDelete: (id: number) => void
}

function PendingRound({ prId, number, comments, onDelete }: PendingRoundProps) {
  return (
    <div className="round round-pending">
      <div className="round-head">
        <span className="round-badge"><IterationsIcon size={16} /></span>
        <h2 className="round-title">Round {number}</h2>
        <span className="label label-attention">Pending</span>
        {comments.length > 0 && (
          <span className="round-summary">{plural(comments.length, 'comment')} not sent yet</span>
        )}
      </div>
      <div className="timeline">
        {comments.map((c) => (
          <TimelineItem key={c.id} icon={<CommentIcon size={16} />}>
            <CommentBox comment={c} showLocation onDelete={onDelete} />
          </TimelineItem>
        ))}
        {comments.length === 0 && (
          <TimelineItem icon={<FileDiffIcon size={16} />}>
            <span>
              Comment on lines in <a href={`#/prs/${prId}/files`}>Files changed</a> to start this round, then send
              the round to the agent.
            </span>
          </TimelineItem>
        )}
      </div>
    </div>
  )
}
