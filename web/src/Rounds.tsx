import type { AgentRun, AgentRunDetail, Approval, ApprovalAsked, CommentReply, ReviewComment, RunCommit, RunEvent } from '@kaizen/server/types'
import {
  CheckCircleFillIcon,
  ChevronRightIcon,
  CommentIcon,
  DotFillIcon,
  FileDiffIcon,
  GitCommitIcon,
  HubotIcon,
  IterationsIcon,
  RepoPushIcon,
  ShieldIcon,
  StopIcon,
  ToolsIcon,
  TrashIcon,
  UnfoldIcon,
  XCircleFillIcon,
} from '@primer/octicons-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { api } from './api.ts'
import { ApprovalRequest } from './Approval.tsx'
import { CommentBox, type GitHubReply } from './Comment.tsx'
import { GitHubReplies } from './GitHubReplies.tsx'
import { hasCommits, tipRunId } from './runs.ts'
import { Markdown } from './Markdown.tsx'
import { Steps } from './Steps.tsx'
import { Text } from './Text.tsx'
import { toast } from './toast.ts'
import { duration, timeAgo } from './time.ts'

const SHOWN_ROUNDS = 3

/**
 * Rounds show newest first: the latest 3, the pushable and the running one, the rest behind "Show older rounds".
 * `showPending` shows the next round, empty or not, above the sent ones.
 * `onReviewed` fires after the reviewer pushes or discards a round's commits.
 * `pushTarget` names the branch Push updates, `<owner>:<branch>` for a fork PR.
 * `pushRefusal` says why Kaizen cannot push to the PR's head branch; null when it can.
 * `onRepliedOnGitHub` fires after the reviewer posts an agent's reply to a GitHub thread.
 * `githubReplyOf` lets the reviewer post the agent's reply to a comment on its GitHub thread.
 * `onFollowUp` saves a pending comment on the lines of a sent one, to answer the agent's reply to it.
 * `onApproved` sends the pending comments again after the reviewer approves what stopped the latest round.
 * `asked` lists the approvals Send found the next round needs; `onDecided` gets each decision on them.
 * `focusRound` is the run whose round shows, hidden or not, and scrolls into view.
 */
type Props = {
  prId: number
  showPending: boolean
  pushTarget: string
  pushRefusal: string | null
  runs: AgentRun[]
  comments: ReviewComment[]
  unresolvedThreads: Set<string>
  roundOf: (runId: number) => number
  onDelete: (id: number) => void
  onEdit: (id: number, body: string) => Promise<void>
  onRunFinished: () => void
  onReviewed: () => void
  onRepliedOnGitHub: (reply: CommentReply) => void
  githubReplyOf: (comment: ReviewComment) => GitHubReply | undefined
  onFollowUp: (comment: ReviewComment, body: string) => Promise<void>
  onApproved: () => void
  asked: ApprovalAsked[]
  onDecided: (approval: Approval) => void
  focusRound: number | null
}

export function Rounds(props: Props) {
  const { prId, showPending, pushTarget, runs, comments, unresolvedThreads, roundOf, onDelete, onEdit, onRunFinished, onReviewed } = props
  const { pushRefusal, onRepliedOnGitHub, githubReplyOf, onFollowUp, onApproved, asked, onDecided, focusRound } = props
  const [showOlder, setShowOlder] = useState(false)
  const running = runs.some((r) => r.status === 'running')
  const tipId = tipRunId(runs)
  const shown = runs.map(
    (r, i) => showOlder || i < SHOWN_ROUNDS || r.id === tipId || r.id === focusRound || r.status === 'running',
  )
  const firstHidden = shown.indexOf(false)
  const hidden = shown.filter((s) => !s).length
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
      {showPending && (
        <PendingRound
          prId={prId}
          number={runs.length + 1}
          comments={pending}
          hrefOf={hrefOf}
          onDelete={onDelete}
          onEdit={onEdit}
          asked={asked}
          onDecided={onDecided}
        />
      )}
      {runs.map((run, i) =>
        shown[i] ? (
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
                ? {
                    pushTarget,
                    blocker: running ? 'Wait for the agent to finish' : undefined,
                    pushBlocker: pushRefusal ?? undefined,
                    onReviewed,
                  }
                : null
            }
            onFinished={onRunFinished}
            onRepliedOnGitHub={onRepliedOnGitHub}
            githubReplyOf={githubReplyOf}
            onFollowUp={onFollowUp}
            onApproved={run.id === runs[0]?.id ? onApproved : null}
            focused={run.id === focusRound}
          />
        ) : (
          i === firstHidden && (
            <div key="older" className="round-head round-older">
              <span className="round-badge"><UnfoldIcon size={16} /></span>
              <button type="button" className="btn btn-sm btn-invisible" onClick={() => setShowOlder(true)}>
                Show {plural(hidden, 'older round')}
              </button>
            </div>
          )
        ),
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

/** Set on the one round whose commits can be pushed or discarded now; `pushBlocker` disables Push alone. */
export type Review = {
  pushTarget: string
  blocker: string | undefined
  pushBlocker: string | undefined
  onReviewed: () => void
}

type RoundProps = {
  prId: number
  number: number
  run: AgentRun
  comments: ReviewComment[]
  unresolvedThreads: Set<string>
  hrefOf: (comment: ReviewComment) => string
  review: Review | null
  onFinished: () => void
  onRepliedOnGitHub: (reply: CommentReply) => void
  githubReplyOf: (comment: ReviewComment) => GitHubReply | undefined
  onFollowUp: (comment: ReviewComment, body: string) => Promise<void>
  /** Set on the latest round only, which alone shows the request that stopped it. */
  onApproved: (() => void) | null
  focused: boolean
}

function Round(props: RoundProps) {
  const { prId, number, run, comments, unresolvedThreads, hrefOf, review, onFinished, onRepliedOnGitHub } = props
  const { githubReplyOf, onFollowUp, onApproved, focused } = props
  const detail = useRunDetail(run, onFinished)
  const head = useRef<HTMLDivElement>(null)
  const loaded = detail !== null
  useEffect(() => {
    if (focused && loaded) head.current?.scrollIntoView({ block: 'start' })
  }, [focused, loaded])
  const [decided, setDecided] = useState<Approval | null>(null)
  const fetched = detail ? { ...detail, outcome: run.outcome } : { ...run, events: [], commits: [], replies: [], approval: null }
  const shown = decided && decided.id === fetched.approval?.id ? { ...fetched, approval: decided } : fetched
  const setup = shown.events.filter((e) => e.kind === 'setup')
  const refused = new Set(shown.events.filter((e) => e.kind === 'refused').map((e) => e.text))
  const steps = shown.events.filter((e) => e.kind === 'tool' || (e.kind === 'text' && e.text !== shown.result))
  // Until the agent logs its first event, the run is still in setup, or failed there.
  const inSetup = shown.events.at(-1)?.kind === 'setup' && shown.status !== 'succeeded'
  const changed = hasCommits(shown)

  return (
    <div className="round">
      <div className="round-head" ref={head}>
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
              githubReply={githubReplyOf(c)}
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
              approval={inSetup ? shown.approval : null}
              request={
                inSetup && shown.approval && onApproved ? (
                  <ApprovalRequest
                    approval={shown.approval}
                    reason={shown.error}
                    onDecided={(a) => {
                      setDecided(a)
                      if (a.status === 'approved') onApproved()
                    }}
                  />
                ) : null
              }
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
            {steps.length > 0 && <Steps events={steps} refused={refused} live={shown.status === 'running'} />}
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
                  unresolved={unresolvedThreads}
                  onPosted={onRepliedOnGitHub}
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
 * `approval` is the request the last step stopped on, and `request` shows it in place of the step's error.
 */
type SetupProps = {
  steps: RunEvent[]
  status: AgentRun['status']
  error: string | null
  endedAt: string | null
  approval: Approval | null
  request: ReactNode
}

function Setup({ steps, status, error, endedAt, approval, request }: SetupProps) {
  const last = steps.length - 1
  return (
    <>
      <div className="timeline-line">
        <strong>Kaizen</strong>
        <span>
          {status === 'running' && 'is preparing the worktree'}
          {status === 'succeeded' && 'prepared the worktree'}
          {status === 'failed' && (approval ? 'stopped for your approval' : 'could not prepare the worktree')}
        </span>
        {approval?.status === 'pending' && <span className="label label-attention">Needs approval</span>}
        {approval?.status === 'approved' && <span className="label label-success">Approved</span>}
        {approval?.status === 'declined' && <span className="label">Declined</span>}
        {!approval && status !== 'succeeded' && <RunStatus status={status} />}
      </div>
      <details className="steps" open={status !== 'succeeded'}>
        <summary>
          <ChevronRightIcon size={16} className="steps-chevron" />
          {plural(steps.length, 'setup step')}
        </summary>
        <ol className="checks">
          {steps.map((step, i) => {
            const state = i < last ? 'succeeded' : status === 'failed' && approval ? 'approval' : status
            return (
              <li key={step.seq} className={`check check-${state}`}>
                {state === 'succeeded' && <CheckCircleFillIcon size={16} aria-label="Done" />}
                {state === 'running' && <DotFillIcon size={16} aria-label="In progress" />}
                {state === 'failed' && <XCircleFillIcon size={16} aria-label="Failed" />}
                {state === 'approval' && <ShieldIcon size={16} aria-label="Stopped for your approval" />}
                <span>{step.text}</span>
                {step.at && (
                  <span className="check-duration">{duration(step.at, steps[i + 1]?.at ?? endedAt ?? undefined)}</span>
                )}
                {state !== 'succeeded' && state !== 'running' && error && !request && <p className="check-error">{error}</p>}
              </li>
            )
          })}
        </ol>
      </details>
      {request}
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
  const pushBlocker = review.blocker ?? review.pushBlocker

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
        disabled={busy || !!pushBlocker}
        title={pushBlocker}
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
        to <span className="ref">{review.pushTarget}</span>
      </span>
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
  hrefOf: (comment: ReviewComment) => string
  onDelete: (id: number) => void
  onEdit: (id: number, body: string) => Promise<void>
  asked: ApprovalAsked[]
  onDecided: (approval: Approval) => void
}

function PendingRound({ prId, number, comments, hrefOf, onDelete, onEdit, asked, onDecided }: PendingRoundProps) {
  const open = asked.filter((a) => a.approval.status === 'pending')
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
        {asked.map(({ approval, reason }) => (
          <TimelineItem key={approval.id} icon={<ShieldIcon size={16} />}>
            <ApprovalRequest
              approval={approval}
              reason={reason}
              runs={open.length === 1 && open[0]!.approval.id === approval.id}
              onDecided={onDecided}
            />
          </TimelineItem>
        ))}
        {comments.map((c) => (
          <TimelineItem key={c.id} icon={<CommentIcon size={16} />}>
            <CommentBox comment={c} locationHref={hrefOf(c)} onDelete={onDelete} onEdit={onEdit} />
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
