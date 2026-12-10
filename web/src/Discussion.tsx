import type { Discussion as DiscussionData, DiscussionEvent, RunEvent } from '@kaizen/server/types'
import { AlertIcon, CodeReviewIcon, HubotIcon, PersonIcon } from '@primer/octicons-react'
import { useEffect, useState, type KeyboardEvent } from 'react'
import { api } from './api.ts'
import { Markdown } from './Markdown.tsx'
import { TimelineItem } from './Rounds.tsx'
import { Steps } from './Steps.tsx'
import { duration, timeAgo } from './time.ts'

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

/** The PR's last discussion with the agent, which `/code-review` starts; `blocker` says why none can start. */
type Props = { prId: number; blocker: string | undefined }

export function Discussion({ prId, blocker }: Props) {
  const [discussion, setDiscussion] = useState<DiscussionData | null | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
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
      })
    timer = setTimeout(poll, 1500)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [discussionId, running])

  async function askQuestion(body: string) {
    setDiscussion(await api.ask(discussion!.id, body))
  }

  async function startReview() {
    setError(null)
    try {
      setDiscussion(await api.startCodeReview(prId))
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const failure = error && (
    <p className="flash flash-danger">
      <AlertIcon size={16} />
      <span className="flash-message">{error}</span>
    </p>
  )

  if (discussion === undefined) {
    return failure || <div className="skeleton skeleton-file" aria-busy="true" aria-label="Loading the discussion" />
  }

  if (discussion === null) {
    return (
      <section className="discussion">
        {failure}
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

  const turns = toTurns(discussion.events)
  return (
    <section className="discussion">
      {failure}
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
          <TurnItems key={turn.ask.seq} turn={turn} live={running && i === turns.length - 1} />
        ))}
      </div>
      <Ask blocker={running ? 'The agent is still replying' : undefined} onAsk={askQuestion} />
    </section>
  )
}

function TurnItems({ turn, live }: { turn: Turn; live: boolean }) {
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
        {refused.size > 0 && (
          <p className="flash flash-attention">
            <AlertIcon size={16} />
            <span className="flash-message">
              Permissions refused {refused.size === 1 ? 'a tool call' : `${refused.size} tool calls`}. The review only
              reads the code.
            </span>
          </p>
        )}
        {shownSteps.length > 0 && <Steps events={shownSteps} refused={refused} live={live} />}
        {answer && (
          <article className="comment comment-agent">
            <header className="comment-header">
              <div className="comment-meta"><strong>Agent</strong></div>
            </header>
            <div className="comment-body markdown"><Markdown>{answer.text}</Markdown></div>
          </article>
        )}
        {failed && (
          <p className="flash flash-danger">
            <AlertIcon size={16} />
            <span className="flash-message">{failed.text}</span>
          </p>
        )}
      </TimelineItem>
    </>
  )
}

function Ask({ blocker, onAsk }: { blocker: string | undefined; onAsk: (body: string) => Promise<void> }) {
  const [body, setBody] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit() {
    if (!body.trim() || sending || blocker) return
    setSending(true)
    setError(null)
    try {
      await onAsk(body)
      setBody('')
    } catch (e) {
      setError((e as Error).message)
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
      {error && <p className="inline-error">{error}</p>}
      <div className="composer-actions">
        <span className="composer-hint">⌘↵ to ask</span>
        <button className="btn btn-primary" disabled={sending || !!blocker || !body.trim()} title={blocker} onClick={submit}>
          {sending ? 'Asking…' : 'Ask'}
        </button>
      </div>
    </div>
  )
}
