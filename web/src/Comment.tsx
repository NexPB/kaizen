import type { ReviewComment } from '@kaizen/server/types'
import { TrashIcon } from '@primer/octicons-react'
import { useState, type KeyboardEvent } from 'react'
import { Markdown } from './Markdown.tsx'
import { timeAgo } from './time.ts'

/** `roundOf` shows which round a comment belongs to; leave it out where the round is already on screen. */
type CommentBoxProps = {
  comment: ReviewComment
  roundOf?: (runId: number) => number
  showLocation?: boolean
  onDelete?: (id: number) => void
}

export function CommentBox({ comment, roundOf, showLocation, onDelete }: CommentBoxProps) {
  const file = comment.path.split('/').pop()
  return (
    <article className="comment">
      <header className="comment-header">
        <div className="comment-meta">
          <strong>You</strong>
          <span>
            commented {timeAgo(comment.createdAt)}
            {showLocation && (
              <>
                {' on '}
                <code title={comment.path}>
                  {file}:{comment.line}
                </code>
                {comment.side === 'old' ? ', a removed line' : ''}
              </>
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
    </article>
  )
}

export function Composer({ onSubmit, onCancel }: { onSubmit: (body: string) => Promise<void>; onCancel: () => void }) {
  const [body, setBody] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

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
      <textarea
        className="form-control"
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Leave a comment for the agent"
        aria-label="Comment"
        autoFocus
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
