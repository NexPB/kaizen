import type {
  Discussion as DiscussionData,
  DiscussionEvent,
  GitHubLineComment,
  ReviewComment,
  RunEvent,
} from '@kaizen/server/types'
import { AlertIcon, CodeReviewIcon, HubotIcon, LinkExternalIcon, MarkGithubIcon, PersonIcon } from '@primer/octicons-react'
import { useEffect, useState, type KeyboardEvent, type ReactNode } from 'react'
import { api } from './api.ts'
import { ApprovalRequest } from './Approval.tsx'
import { BatchBar } from './BatchBar.tsx'
import { askToNotify } from './notify.ts'
import { Composer } from './Comment.tsx'
import { splitFindings, type Finding } from './findings.ts'
import { Markdown } from './Markdown.tsx'
import { TimelineItem } from './Rounds.tsx'
import { Steps } from './Steps.tsx'
import { duration, timeAgo } from './time.ts'
import { toast } from './toast.ts'

/** A message from the reviewer and the agent's events in reply to it. */
type Turn = { ask: DiscussionEvent; events: DiscussionEvent[] }

function toTurns(events: DiscussionEvent[]): Turn[] {
  const turns: Turn[] = []
  for (const e of events) {
    if (e.kind === 'user') turns.push({ ask: e, events: [] })
    else turns.at(-1)?.events.push(e)
  }
  return turns
}

const isStep = (e: DiscussionEvent): e is RunEvent & DiscussionEvent => e.kind === 'text' || e.kind === 'tool'

/**
 * The PR's last discussion with the agent, which `/code-review` starts; `blocker` says why none can start.
 * `onAddFinding` saves a pending comment on a finding's lines at `headSha`, the commit the review read.
 * `onSend` sends the next round; `sendBlocker` says why it cannot be sent, whatever it holds.
 * `onReplyEnded` fires when a reply the page watched ends, `ok` false when it failed.
 */
type Props = {
  prId: number
  blocker: string | undefined
  comments: ReviewComment[]
  roundOf: (runId: number) => number
  sendBlocker: string | undefined
  onAddFinding: (finding: Finding, headSha: string, body: string) => Promise<void>
  onSend: () => Promise<void>
  onReplyEnded: (ok: boolean) => void
}

export function Discussion(props: Props) {
  const { prId, blocker, comments, roundOf, sendBlocker, onAddFinding, onSend, onReplyEnded } = props
  const [discussion, setDiscussion] = useState<DiscussionData | null | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const [picked, setPicked] = useState<Map<string, Finding>>(() => new Map())
  const discussionId = discussion?.id
  const running = discussion?.running ?? false

  useEffect(() => {
    let current = true
    api.getLatestDiscussion(prId).then(
      (d) => current && setDiscussion(d),
      (e: Error) => current && setError(e.message),
    )
    return () => {
      current = false
    }
  }, [prId])

  useEffect(() => {
    if (!running || discussionId === undefined) return
    let current = true
    let timer: ReturnType<typeof setTimeout>
    const poll = () =>
      api.getDiscussion(discussionId).then((d) => {
        if (!current) return
        setDiscussion(d)
        if (d.running) timer = setTimeout(poll, 1500)
        else onReplyEnded(d.events.at(-1)?.kind !== 'error')
      })
    timer = setTimeout(poll, 1500)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [discussionId, running, onReplyEnded])

  const replies = discussion?.events.length ?? 0
  useEffect(() => {
    if (discussionId !== undefined && !running && replies > 0) api.markDiscussionSeen(discussionId).catch(() => {})
  }, [discussionId, running, replies])

  async function askQuestion(body: string) {
    askToNotify()
    setDiscussion(await api.ask(discussion!.id, body))
  }

  function pick(key: string, finding: Finding | null) {
    setPicked((p) => {
      const next = new Map(p)
      if (finding) next.set(key, finding)
      else next.delete(key)
      return next
    })
  }

  async function addPicked(send: boolean) {
    const { headSha } = discussion!
    for (const finding of picked.values()) {
      if (!isDone(finding)) await onAddFinding(finding, headSha, `${finding.text}\n`)
    }
    setPicked(new Map())
    if (send) await onSend()
  }

  async function commentOnGitHub(finding: Finding, body: string) {
    const { path, startLine, line } = finding
    setDiscussion(await api.commentOnGitHub(discussion!.id, { path, startLine, line }, body))
  }

  async function startReview() {
    askToNotify()
    setPicked(new Map())
    try {
      setDiscussion(await api.startCodeReview(prId))
    } catch (e) {
      toast((e as Error).message)
    }
  }

  if (discussion === undefined) {
    return error ? (
      <p className="flash flash-danger">
        <AlertIcon size={16} />
        <span className="flash-message">{error}</span>
      </p>
    ) : (
      <div className="skeleton skeleton-file" aria-busy="true" aria-label="Loading the discussion" />
    )
  }

  if (discussion === null) {
    return (
      <section className="discussion">
        <div className="box box-empty">
          <CodeReviewIcon size={24} />
          <h2>Discuss a code review</h2>
          <p className="muted">
            The agent runs <code>/code-review</code> on the pull request&apos;s head, then answers your questions about
            what it found. It reads the code and changes nothing.
          </p>
          <button className="btn btn-primary" disabled={!!blocker} title={blocker} onClick={startReview}>
            <CodeReviewIcon size={16} />
            Run code review
          </button>
        </div>
      </section>
    )
  }

  const isDone = (f: Finding) =>
    !!addedComment(comments, discussion.headSha, f) || !!postedComment(discussion.githubComments, f)
  const turns = toTurns(discussion.events)
  return (
    <section className="discussion">
      <div className="round-head">
        <span className="round-badge"><CodeReviewIcon size={16} /></span>
        <h2 className="round-title">Code review</h2>
        <span className="round-summary">
          of <code>{discussion.headSha.slice(0, 7)}</code> · started {timeAgo(discussion.startedAt)}
        </span>
        <button
          className="btn btn-sm round-changes"
          disabled={!!blocker || running}
          title={running ? 'The agent is still replying' : blocker}
          onClick={startReview}
        >
          <CodeReviewIcon size={16} />
          New code review
        </button>
      </div>
      <div className="timeline">
        {turns.map((turn, i) => (
          <TurnItems
            key={turn.ask.seq}
            turn={turn}
            live={running && i === turns.length - 1}
            request={
              !running &&
              i === turns.length - 1 &&
              discussion.approval &&
              discussion.approval.status !== 'approved' &&
              turn.events.at(-1)?.kind === 'error' ? (
                <ApprovalRequest
                  approval={discussion.approval}
                  reason={turn.events.at(-1)!.text}
                  onDecided={(a) => {
                    if (a.status === 'approved') void startReview()
                  }}
                />
              ) : null
            }
            findings={{
              prId,
              headSha: discussion.headSha,
              comments,
              githubComments: discussion.githubComments,
              roundOf,
              onAdd: onAddFinding,
              onPost: commentOnGitHub,
              picked,
              onPick: pick,
            }}
          />
        ))}
      </div>
      <Ask blocker={running ? 'The agent is still replying' : undefined} onAsk={askQuestion} />
      <BatchBar
        count={[...picked.values()].filter((f) => !isDone(f)).length}
        noun={['finding', 'findings']}
        sendBlocker={sendBlocker}
        onAdd={addPicked}
        onClear={() => setPicked(new Map())}
      />
    </section>
  )
}

type FindingsContext = {
  prId: number
  headSha: string
  comments: ReviewComment[]
  githubComments: GitHubLineComment[]
  roundOf: (runId: number) => number
  onAdd: Props['onAddFinding']
  onPost: (finding: Finding, body: string) => Promise<void>
  picked: Map<string, Finding>
  onPick: (key: string, finding: Finding | null) => void
}

/** `request` is the approval the turn stopped for, shown in place of its error. */
type TurnProps = { turn: Turn; live: boolean; request: ReactNode; findings: FindingsContext }

function TurnItems({ turn, live, request, findings }: TurnProps) {
  const steps = turn.events.filter(isStep)
  const refused = new Set(turn.events.filter((e) => e.kind === 'refused').map((e) => e.text))
  const failed = turn.events.find((e) => e.kind === 'error')
  const last = steps.at(-1)
  const answer = !live && last?.kind === 'text' ? last : undefined
  const shownSteps = answer ? steps.slice(0, -1) : steps
  const command = turn.ask.text.startsWith('/')

  return (
    <>
      <TimelineItem icon={<PersonIcon size={16} />}>
        {command ? (
          <div className="timeline-line">
            <strong>You</strong> ran <code>{turn.ask.text}</code>
            <span>{timeAgo(turn.ask.at)}</span>
          </div>
        ) : (
          <article className="comment">
            <header className="comment-header">
              <div className="comment-meta"><strong>You</strong> asked {timeAgo(turn.ask.at)}</div>
            </header>
            <div className="comment-body markdown"><Markdown>{turn.ask.text}</Markdown></div>
          </article>
        )}
      </TimelineItem>
      <TimelineItem icon={<HubotIcon size={16} />}>
        <div className="timeline-line">
          <strong>Agent</strong>
          <span>
            {live ? `is replying · ${duration(turn.ask.at)}` : failed ? 'could not reply' : 'replied'}
          </span>
        </div>
        {shownSteps.length > 0 && <Steps events={shownSteps} refused={refused} live={live} />}
        {answer && (
          <article className="comment comment-agent">
            <header className="comment-header">
              <div className="comment-meta"><strong>Agent</strong></div>
            </header>
            {splitFindings(answer.text).map((segment, i) =>
              'finding' in segment ? (
                <FindingItem
                  key={i}
                  pickKey={`${turn.ask.seq}:${segment.finding.number}`}
                  finding={segment.finding}
                  context={findings}
                />
              ) : (
                <div key={i} className="comment-body markdown"><Markdown>{segment.markdown}</Markdown></div>
              ),
            )}
          </article>
        )}
        {request}
        {failed && !request && (
          <p className="flash flash-danger">
            <AlertIcon size={16} />
            <span className="flash-message">{failed.text}</span>
          </p>
        )}
      </TimelineItem>
    </>
  )
}

const SEVERITY_LABELS: Record<string, string> = {
  Important: 'label-danger',
  'Pre-existing': 'label-done',
}

/** The comment made from `finding`: one on its path and last line in the diff at `headSha`. */
function addedComment(comments: ReviewComment[], headSha: string, finding: Finding): ReviewComment | undefined {
  return comments.find(
    (c) =>
      c.baseSha === null &&
      c.commitSha === headSha &&
      c.path === finding.path &&
      c.side === 'new' &&
      c.line === finding.line,
  )
}

function postedComment(posted: GitHubLineComment[], finding: Finding): GitHubLineComment | undefined {
  return posted.find((c) => c.path === finding.path && c.line === finding.line)
}

type FindingItemProps = { pickKey: string; finding: Finding; context: FindingsContext }

function FindingItem({ pickKey, finding, context }: FindingItemProps) {
  const { prId, headSha, comments, githubComments, roundOf, onAdd, onPost, picked, onPick } = context
  const [composing, setComposing] = useState<'round' | 'github' | null>(null)
  const added = addedComment(comments, headSha, finding)
  const posted = postedComment(githubComments, finding)
  const lines = finding.startLine === null ? `${finding.line}` : `${finding.startLine}-${finding.line}`
  const place = <code>{finding.path}:{lines}</code>

  async function submit(body: string) {
    if (composing === 'github') await onPost(finding, body)
    else await onAdd(finding, headSha, body)
    setComposing(null)
  }

  return (
    <div className="finding">
      <div className="finding-head">
        {added || posted ? (
          <span className="finding-number">{finding.number}.</span>
        ) : (
          <label className="finding-number finding-pick">
            <input
              type="checkbox"
              checked={picked.has(pickKey)}
              onChange={(e) => onPick(pickKey, e.target.checked ? finding : null)}
              aria-label={`Pick finding ${finding.number}`}
            />
            {finding.number}.
          </label>
        )}
        <span className={`label ${SEVERITY_LABELS[finding.severity] ?? ''}`}>{finding.severity}</span>
        {added ? (
          <a href={`#/prs/${prId}/files?comment=${added.id}`} title="Show the comment in the diff">{place}</a>
        ) : (
          place
        )}
        {added &&
          (added.runId === null ? (
            <span className="label label-attention">Pending</span>
          ) : (
            <span className="label">Round {roundOf(added.runId)}</span>
          ))}
        {posted && (
          <a className="finding-github" href={posted.url} target="_blank" rel="noreferrer">
            <MarkGithubIcon size={16} />
            {/* GitHub refuses lines outside the diff; those go to the PR's conversation. */}
            {posted.url.includes('#issuecomment-') ? 'Commented on the conversation' : 'Commented on the line'}
            <LinkExternalIcon size={12} />
          </a>
        )}
        {!added && !posted && !composing && (
          <span className="finding-actions">
            <button
              className="btn btn-sm"
              title="Post it on the pull request for its author"
              onClick={() => setComposing('github')}
            >
              <MarkGithubIcon size={16} />
              Comment on GitHub
            </button>
            <button className="btn btn-sm" onClick={() => setComposing('round')}>
              <HubotIcon size={16} />
              Add to next round
            </button>
          </span>
        )}
      </div>
      <div className="markdown"><Markdown>{finding.text}</Markdown></div>
      {composing && (
        <div className="finding-composer">
          <Composer
            range={null}
            initialBody={`${finding.text}\n`}
            onBody={() => {}}
            onSubmit={submit}
            onCancel={() => setComposing(null)}
            {...(composing === 'github' && {
              placeholder: 'Leave a comment for the author',
              submitLabel: 'Comment on GitHub',
              submittingLabel: 'Posting…',
            })}
          />
        </div>
      )}
    </div>
  )
}

function Ask({ blocker, onAsk }: { blocker: string | undefined; onAsk: (body: string) => Promise<void> }) {
  const [body, setBody] = useState('')
  const [sending, setSending] = useState(false)

  async function submit() {
    if (!body.trim() || sending || blocker) return
    setSending(true)
    try {
      await onAsk(body)
      setBody('')
    } catch (e) {
      toast((e as Error).message)
    }
    setSending(false)
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) submit()
  }

  return (
    <div className="discussion-ask">
      <textarea
        className="form-control"
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Ask the agent about its review"
        aria-label="Question for the agent"
      />
      <div className="composer-actions">
        <button
          className="btn btn-primary"
          disabled={sending || !!blocker || !body.trim()}
          title={blocker ?? 'Ask (⌘↵)'}
          aria-keyshortcuts="Meta+Enter Control+Enter"
          onClick={submit}
        >
          {sending ? 'Asking…' : 'Ask'}
        </button>
      </div>
    </div>
  )
}
