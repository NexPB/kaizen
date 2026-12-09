import type { CommentReply, ReplyAction, ReviewComment } from '@kaizen/server/types'
import { HubotIcon, TrashIcon } from '@primer/octicons-react'
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { lineRange } from './lines.ts'
import { Markdown } from './Markdown.tsx'
import { timeAgo } from './time.ts'

/**
 * `roundOf` shows which round a comment belongs to; leave it out where the round is already on screen.
 * `locationHref` shows the comment's file and line, linked to the diff it was made on.
 * `reply` shows what the agent reported doing with the comment, under it in the same box.
 */
type CommentBoxProps = {
  comment: ReviewComment
  roundOf?: (runId: number) => number
  locationHref?: string
  focused?: boolean
  reply?: CommentReply
  onDelete?: (id: number) => void
}

export function CommentBox({ comment, roundOf, locationHref, focused, reply, onDelete }: CommentBoxProps) {
  const file = comment.path.split('/').pop()
  const range = lineRange(comment)
  return (
    <article id={`comment-${comment.id}`} className={`comment ${focused ? 'comment-focused' : ''}`}>
      <header className="comment-header">
        <div className="comment-meta">
          <strong>You</strong>
          <span>
            commented {timeAgo(comment.createdAt)}
            {locationHref ? (
              <>
                {' on '}
                <a href={locationHref} title={`Show ${comment.path} in the diff`}>
                  <code>
                    {file}:{range ?? comment.line}
                  </code>
                </a>
                {!range && comment.side === 'old' ? ', a removed line' : ''}
              </>
            ) : (
              range && ` on lines ${range}`
            )}
          </span>
          {roundOf &&
            (comment.runId === null ? (
              <span className="label label-attention">Pending</span>
            ) : (
              <span className="label">Round {roundOf(comment.runId)}</span>
            ))}
        </div>
        {onDelete && comment.runId === null && (
          <button
            className="btn btn-invisible btn-sm btn-danger-invisible"
            onClick={() => onDelete(comment.id)}
            aria-label="Delete comment"
          >
            <TrashIcon size={16} />
          </button>
        )}
      </header>
      <div className="comment-body markdown"><Markdown>{comment.body}</Markdown></div>
      {reply && <AgentReply reply={reply} />}
    </article>
  )
}

const ACTION_LABELS: Record<ReplyAction, ReactNode> = {
  changed: <span className="label label-success">Changed</span>,
  no_change: <span className="label">No change</span>,
  declined: <span className="label label-attention">Declined</span>,
}

function AgentReply({ reply }: { reply: CommentReply }) {
  return (
    <div className="comment-reply">
      <div className="comment-meta">
        <HubotIcon size={16} />
        <strong>Agent</strong>
        {ACTION_LABELS[reply.action]}
        {reply.commits.length > 0 && (
          <span>
            in{' '}
            {reply.commits.map((sha, i) => (
              <span key={sha}>
                {i > 0 && ', '}
                <code title={sha}>{sha.slice(0, 7)}</code>
              </span>
            ))}
          </span>
        )}
      </div>
      <div className="markdown"><Markdown>{reply.reason}</Markdown></div>
    </div>
  )
}

// The parent owns `body` so the draft survives the composer moving when the range's last line changes.
/** `initialBody` fills the box when it mounts; `onBody` reports each edit, so a later mount can restore it. */
type ComposerProps = {
  range: string | null
  initialBody: string
  onBody: (body: string) => void
  onSubmit: (body: string) => Promise<void>
  onCancel: () => void
}

export function Composer({ range, initialBody, onBody, onSubmit, onCancel }: ComposerProps) {
  const [body, setBody] = useState(initialBody)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const textarea = useRef<HTMLTextAreaElement>(null)

  // The diff view attaches the composer to the page a few frames after it mounts; focus() does nothing before.
  useEffect(() => {
    let frames = 0
    let frame = requestAnimationFrame(function focus() {
      const el = textarea.current
      if (el?.isConnected && el.getClientRects().length > 0) el.focus()
      else if (frames++ < 30) frame = requestAnimationFrame(focus)
    })
    return () => cancelAnimationFrame(frame)
  }, [])

  async function submit() {
    if (!body.trim() || saving) return
    setSaving(true)
    setError(null)
    try {
      await onSubmit(body)
    } catch (e) {
      setError((e as Error).message)
      setSaving(false)
    }
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) submit()
    if (event.key === 'Escape') onCancel()
  }

  return (
    <div>
      {range && <p className="composer-range">Commenting on lines {range}</p>}
      <textarea
        className="form-control"
        value={body}
        onChange={(e) => {
          setBody(e.target.value)
          onBody(e.target.value)
        }}
        onKeyDown={onKeyDown}
        ref={textarea}
        placeholder="Leave a comment for the agent"
        aria-label="Comment"
      />
      {error && <p className="inline-error">{error}</p>}
      <div className="composer-actions">
        <span className="composer-hint">⌘↵ to add · Esc to cancel</span>
        <button className="btn" onClick={onCancel}>Cancel</button>
        <button className="btn btn-primary" disabled={saving || !body.trim()} onClick={submit}>
          {saving ? 'Adding…' : 'Add comment'}
        </button>
      </div>
    </div>
  )
}
