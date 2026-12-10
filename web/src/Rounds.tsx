import type { AgentRun, AgentRunDetail, CommentReply, ReviewComment, RunCommit, RunEvent } from '@kaizen/server/types'
import {
  AlertIcon,
  CheckCircleFillIcon,
  ChevronRightIcon,
  CommentIcon,
  DotFillIcon,
  FileDiffIcon,
  GitCommitIcon,
  HubotIcon,
  IterationsIcon,
  RepoPushIcon,
  StopIcon,
  ToolsIcon,
  TrashIcon,
  XCircleFillIcon,
} from '@primer/octicons-react'
import { useEffect, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { api } from './api.ts'
import { CommentBox, type GitHubReply } from './Comment.tsx'
import { GitHubReplies } from './GitHubReplies.tsx'
import { hasCommits, tipRunId } from './runs.ts'
import { Markdown } from './Markdown.tsx'
import { Steps, ToolCall } from './Steps.tsx'
import { Text } from './Text.tsx'
import { toast } from './toast.ts'
import { duration, timeAgo } from './time.ts'

/**
 * `showPending` shows the next round, empty or not, after the sent ones.
 * `onReviewed` fires after the reviewer pushes or discards a round's commits.
 * `onRepliedOnGitHub` fires after the reviewer posts an agent's reply to a GitHub thread.
 * `onFollowUp` saves a pending comment on the lines of a sent one, to answer the agent's reply to it.
 */
type Props = {
  prId: number
  showPending: boolean
  headRef: string
  runs: AgentRun[]
  comments: ReviewComment[]
  unresolvedThreads: Set<string>
  roundOf: (runId: number) => number
  onDelete: (id: number) => void
  onRunFinished: () => void
  onReviewed: () => void
  onRepliedOnGitHub: () => void
  onFollowUp: (comment: ReviewComment, body: string) => Promise<void>
}

export function Rounds(props: Props) {
  const { prId, showPending, headRef, runs, comments, unresolvedThreads, roundOf, onDelete, onRunFinished, onReviewed } = props
  const { onRepliedOnGitHub, onFollowUp } = props
  const ascending = [...runs].reverse()
  const running = runs.some((r) => r.status === 'running')
  const tipId = tipRunId(runs)
  const byRun = Map.groupBy(comments, (c) => c.runId ?? 0)
  const pending = byRun.get(0) ?? []

  function hrefOf(comment: ReviewComment): string {
    if (!comment.baseSha) return `#/prs/${prId}/files?comment=${comment.id}`
    const round = runs.find((r) => r.startSha === comment.baseSha && r.endSha === comment.commitSha)
    // A comment whose range is no round's is on one commit of a round.
    const scope = round ? `files/${round.id}` : `commits/${comment.commitSha}`
    return `#/prs/${prId}/${scope}?comment=${comment.id}`
  }

  return (
    <section className="rounds">
      {ascending.map((run) => (
        <Round
          key={run.id}
          prId={prId}
          number={roundOf(run.id)}
          run={run}
          comments={byRun.get(run.id) ?? []}
          unresolvedThreads={unresolvedThreads}
          hrefOf={hrefOf}
          review={
            run.id === tipId
              ? { headRef, blocker: running ? 'Wait for the agent to finish' : undefined, onReviewed }
              : null
          }
          onFinished={onRunFinished}
          onRepliedOnGitHub={onRepliedOnGitHub}
          onFollowUp={onFollowUp}
        />
      ))}
      {showPending && (
        <PendingRound
          prId={prId}
          number={ascending.length + 1}
          comments={pending}
          hrefOf={hrefOf}
          onDelete={onDelete}
        />
      )}
    </section>
  )
}

export function TimelineItem({ icon, children }: { icon: ReactNode; children: ReactNode }) {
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

/** Set on the one round whose commits can be pushed or discarded now. */
export type Review = { headRef: string; blocker: string | undefined; onReviewed: () => void }

type RoundProps = {
  prId: number
  number: number
  run: AgentRun
  comments: ReviewComment[]
  unresolvedThreads: Set<string>
  hrefOf: (comment: ReviewComment) => string
  review: Review | null
  onFinished: () => void
  onRepliedOnGitHub: () => void
  onFollowUp: (comment: ReviewComment, body: string) => Promise<void>
}

function Round(props: RoundProps) {
  const { prId, number, run, comments, unresolvedThreads, hrefOf, review, onFinished, onRepliedOnGitHub, onFollowUp } =
    props
  const [detail, setDetail] = useRunDetail(run, onFinished)
  const shown = detail ? { ...detail, outcome: run.outcome } : { ...run, events: [], commits: [], replies: [] }
  const setup = shown.events.filter((e) => e.kind === 'setup')
  const refused = shown.events.filter((e) => e.kind === 'refused')
  const refusedTexts = new Set(refused.map((e) => e.text))
  const steps = shown.events.filter((e) => e.kind === 'tool' || (e.kind === 'text' && e.text !== shown.result))
  // Until the agent logs its first event, the run is still in setup, or failed there.
  const inSetup = shown.events.at(-1)?.kind === 'setup' && shown.status !== 'succeeded'
  const changed = hasCommits(shown)

  function posted(reply: CommentReply) {
    setDetail((d) => d && { ...d, replies: d.replies.map((r) => (r.commentId === reply.commentId ? reply : r)) })
    onRepliedOnGitHub()
  }

  function githubReply(commentId: number): GitHubReply | undefined {
    const reply = detail?.replies.find((r) => r.commentId === commentId)
    if (!reply || run.outcome === 'discarded') return undefined
    return {
      blocker:
        reply.action === 'changed' && run.outcome !== 'pushed'
          ? 'Push the round first, so the reviewer on GitHub can see its commits'
          : undefined,
      onPost: async (body) => posted(await api.replyOnGitHub(run.id, commentId, body)),
    }
  }

  return (
    <div className="round">
      <div className="round-head">
        <span className="round-badge"><IterationsIcon size={16} /></span>
        <h2 className="round-title">Round {number}</h2>
        <span className="round-summary">
          {comments.length > 0 || run.status === 'running'
            ? plural(comments.length, 'comment')
            : 'Comments returned to pending'}{' '}
          · sent {timeAgo(run.startedAt)}
        </span>
        {hasCommits(run) && (
          <a
            className="btn btn-sm round-changes"
            href={`#/prs/${prId}/files/${run.id}`}
            title={`Review this round's commits, ${run.startSha}..${run.endSha}`}
          >
            <FileDiffIcon size={16} />
            View changes
            <code>{run.startSha!.slice(0, 7)}..{run.endSha!.slice(0, 7)}</code>
          </a>
        )}
        {shown.status === 'running' && <StopRound runId={run.id} />}
      </div>
      <div className="timeline">
        {comments.map((c) => (
          <TimelineItem key={c.id} icon={<CommentIcon size={16} />}>
            <CommentBox
              comment={c}
              locationHref={hrefOf(c)}
              reply={detail?.replies.find((r) => r.commentId === c.id)}
              githubReply={githubReply(c.id)}
              onFollowUp={(body) => onFollowUp(c, body)}
            />
          </TimelineItem>
        ))}
        {setup.length > 0 && (
          <TimelineItem icon={<ToolsIcon size={16} />}>
            <Setup
              steps={setup}
              status={inSetup ? shown.status : 'succeeded'}
              error={inSetup ? shown.error : null}
              endedAt={shown.events.find((e) => e.kind !== 'setup')?.at ?? shown.finishedAt}
            />
          </TimelineItem>
        )}
        {!inSetup && (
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
                  {shown.error}.{' '}
                  {!changed || shown.outcome === 'discarded'
                    ? 'The comments went back to pending, so you can send them again.'
                    : shown.outcome === null &&
                      'The round keeps its comments with its commits. Push the commits, or discard them to send the comments again.'}
                </span>
              </p>
            )}
            {refused.length > 0 && (
              <div className="flash flash-attention">
                <AlertIcon size={16} />
                <span className="flash-message">
                  Permissions refused {plural(refused.length, 'tool call')}. Allow the ones the agent needs in the
                  repository&apos;s <code>.claude/settings.json</code>.
                </span>
                <details className="steps flash-details">
                  <summary>
                    <ChevronRightIcon size={16} className="steps-chevron" />
                    Show the refused calls
                  </summary>
                  <ol className="step-list">
                    {refused.map((e) => <ToolCall key={e.seq} text={e.text} />)}
                  </ol>
                </details>
              </div>
            )}
            {steps.length > 0 && (
              <Steps events={steps} refused={refusedTexts} live={shown.status === 'running'} />
            )}
            {shown.result && (
              <article className="comment comment-agent">
                <header className="comment-header">
                  <div className="comment-meta"><strong>Agent</strong> summarised the round</div>
                </header>
                <div className="comment-body markdown"><Markdown>{shown.result}</Markdown></div>
              </article>
            )}
          </TimelineItem>
        )}
        {shown.status !== 'running' && (!changed || detail) && (
          <TimelineItem icon={<GitCommitIcon size={16} />}>
            {changed ? (
              <>
                <RoundCommits prId={prId} run={shown} commits={shown.commits} review={review} />
                <GitHubReplies
                  run={shown}
                  comments={comments}
                  replies={shown.replies}
                  unresolved={unresolvedThreads}
                  onPosted={posted}
                />
              </>
            ) : (
              <span>No new commits.</span>
            )}
          </TimelineItem>
        )}
      </div>
    </div>
  )
}

/**
 * `status` is the setup's own: running or failed at its last step, else succeeded.
 * `endedAt` is when the last step ended, null while it runs.
 */
type SetupProps = { steps: RunEvent[]; status: AgentRun['status']; error: string | null; endedAt: string | null }

function Setup({ steps, status, error, endedAt }: SetupProps) {
  const last = steps.length - 1
  return (
    <>
      <div className="timeline-line">
        <strong>Kaizen</strong>
        <span>
          {status === 'running' && 'is preparing the worktree'}
          {status === 'succeeded' && 'prepared the worktree'}
          {status === 'failed' && 'could not prepare the worktree'}
        </span>
        {status !== 'succeeded' && <RunStatus status={status} />}
      </div>
      <details className="steps" open={status !== 'succeeded'}>
        <summary>
          <ChevronRightIcon size={16} className="steps-chevron" />
          {plural(steps.length, 'setup step')}
        </summary>
        <ol className="checks">
          {steps.map((step, i) => {
            const state = i < last ? 'succeeded' : status
            return (
              <li key={step.seq} className={`check check-${state}`}>
                {state === 'succeeded' && <CheckCircleFillIcon size={16} aria-label="Done" />}
                {state === 'running' && <DotFillIcon size={16} aria-label="In progress" />}
                {state === 'failed' && <XCircleFillIcon size={16} aria-label="Failed" />}
                <span>{step.text}</span>
                {step.at && (
                  <span className="check-duration">{duration(step.at, steps[i + 1]?.at ?? endedAt ?? undefined)}</span>
                )}
                {state === 'failed' && error && <p className="check-error">{error}</p>}
              </li>
            )
          })}
        </ol>
      </details>
      {status === 'failed' && <p className="round-note">The comments went back to pending, so you can send them again.</p>}
    </>
  )
}

function StopRound({ runId }: { runId: number }) {
  const [stopping, setStopping] = useState(false)

  async function stop() {
    setStopping(true)
    try {
      await api.stopRun(runId)
    } catch (e) {
      toast((e as Error).message)
      setStopping(false)
    }
  }

  return (
    <button
      className="btn btn-sm round-stop"
      disabled={stopping}
      title="Stop the step that runs now and return the comments to pending"
      onClick={stop}
    >
      <StopIcon size={16} />
      {stopping ? 'Stopping…' : 'Stop round'}
    </button>
  )
}

type RoundCommitsProps = { prId: number; run: AgentRun; commits: RunCommit[]; review: Review | null }

function RoundCommits({ prId, run, commits, review }: RoundCommitsProps) {
  return (
    <>
      <div className="timeline-line">
        <span><strong>Agent</strong> added {plural(commits.length, 'commit')}</span>
        <OutcomeLabel outcome={run.outcome} />
      </div>
      <ol className={`commits ${run.outcome === 'discarded' ? 'commits-discarded' : ''}`}>
        {commits.map((c) => (
          <li key={c.sha} className="commit-row">
            <GitCommitIcon size={16} />
            <a className="commit-subject" href={`#/prs/${prId}/commits/${c.sha}`}><Text>{c.subject}</Text></a>
            <a className="commit-sha" href={`#/prs/${prId}/commits/${c.sha}`} title={c.sha}>{c.sha.slice(0, 7)}</a>
          </li>
        ))}
      </ol>
      <RoundReview run={run} count={commits.length} review={review} />
    </>
  )
}

/** Push and Discard for the tip round (`review` set), else why a round that is not pushed has neither. */
export function RoundReview({ run, count, review }: { run: AgentRun; count: number; review: Review | null }) {
  if (review) return <RoundActions run={run} count={count} review={review} />
  if (run.outcome !== null) return null
  return <p className="round-note">A later round builds on these commits. Push or discard from the latest round.</p>
}

export function OutcomeLabel({ outcome }: { outcome: AgentRun['outcome'] }) {
  if (outcome === 'pushed') return <span className="label label-success">Pushed</span>
  if (outcome === 'discarded') return <span className="label">Discarded</span>
  return <span className="label label-attention">Not pushed</span>
}

function RoundActions({ run, count, review }: { run: AgentRun; count: number; review: Review }) {
  const [step, setStep] = useState<'idle' | 'confirm' | 'pushing' | 'discarding'>('idle')
  const busy = step === 'pushing' || step === 'discarding'

  async function act(kind: 'push' | 'discard') {
    setStep(kind === 'push' ? 'pushing' : 'discarding')
    try {
      await (kind === 'push' ? api.pushRun(run.id) : api.discardRun(run.id))
      review.onReviewed()
    } catch (e) {
      toast((e as Error).message)
      setStep('idle')
    }
  }

  return step === 'confirm' || step === 'discarding' ? (
    <div className="round-actions">
      <span>Discard {plural(count, 'commit')} and return the comments to pending?</span>
      <button className="btn btn-sm" disabled={busy} onClick={() => setStep('idle')}>Cancel</button>
      <button className="btn btn-sm btn-danger" disabled={busy} onClick={() => act('discard')} autoFocus>
        {step === 'discarding' ? 'Discarding…' : 'Discard commits'}
      </button>
    </div>
  ) : (
    <div className="round-actions">
      <button
        className="btn btn-sm"
        disabled={busy || !!review.blocker}
        title={review.blocker}
        onClick={() => act('push')}
      >
        <RepoPushIcon size={16} />
        {step === 'pushing' ? 'Pushing…' : 'Approve & push'}
      </button>
      <button
        className="btn btn-sm btn-danger"
        disabled={busy || !!review.blocker}
        title={review.blocker}
        onClick={() => setStep('confirm')}
      >
        <TrashIcon size={16} />
        Discard
      </button>
      <span>
        to <span className="ref">{review.headRef}</span>
      </span>
    </div>
  )
}

function RunStatus({ status }: { status: AgentRun['status'] }) {
  if (status === 'running') return <span className="label label-accent">Running</span>
  if (status === 'succeeded') return <span className="label label-success">Done</span>
  return <span className="label label-danger">Failed</span>
}

function useRunDetail(
  run: AgentRun,
  onFinished: () => void,
): [AgentRunDetail | null, Dispatch<SetStateAction<AgentRunDetail | null>>] {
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

  return [detail, setDetail]
}

type PendingRoundProps = {
  prId: number
  number: number
  comments: ReviewComment[]
  hrefOf: (comment: ReviewComment) => string
  onDelete: (id: number) => void
}

function PendingRound({ prId, number, comments, hrefOf, onDelete }: PendingRoundProps) {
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
            <CommentBox comment={c} locationHref={hrefOf(c)} onDelete={onDelete} />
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
