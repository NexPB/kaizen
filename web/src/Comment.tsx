import type { CommentReply, GitHubThread, ReplyAction, ReviewComment } from '@kaizen/server/types'
import { HubotIcon, LinkExternalIcon, MarkGithubIcon, ReplyIcon, TrashIcon } from '@primer/octicons-react'
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { lineRange } from './lines.ts'
import { Markdown } from './Markdown.tsx'
import { draftGitHubReply } from './thread.ts'
import { timeAgo } from './time.ts'
import { toast } from './toast.ts'

/**
 * `roundOf` shows which round a comment belongs to; leave it out where the round is already on screen.
 * `locationHref` shows the comment's file and line, linked to the diff it was made on.
 * `reply` shows what the agent reported doing with the comment, under it in the same box.
 * `githubReply` lets the reviewer post `reply` to the GitHub thread the comment was made from.
 */
type CommentBoxProps = {
  comment: ReviewComment
  roundOf?: (runId: number) => number
  locationHref?: string
  focused?: boolean
  reply?: CommentReply
  githubReply?: GitHubReply
  onDelete?: (id: number) => void
}

export function CommentBox({ comment, roundOf, locationHref, focused, reply, githubReply, onDelete }: CommentBoxProps) {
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
                    {file}
                    {comment.line !== null && `:${range ?? comment.line}`}
                  </code>
                </a>
                {!range && comment.line !== null && comment.side === 'old' ? ', a removed line' : ''}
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
      {reply && <AgentReply reply={reply} github={comment.githubThreadId ? githubReply : undefined} />}
    </article>
  )
}

/**
 * A review thread from GitHub, read-only: its first comment heads the box and the replies follow.
 * `added` is the comment made from the thread; without it, `onAdd` offers to make one and `onPick` shows a checkbox.
 * `showPath` names the file, linked to `pathHref` when given.
 */
type GitHubThreadBoxProps = {
  thread: GitHubThread
  showPath?: boolean
  pathHref?: string
  focused?: boolean
  added: ReviewComment | undefined
  roundOf: (runId: number) => number
  onAdd: (() => void) | undefined
  picked?: boolean
  onPick?: (picked: boolean) => void
}

export function GitHubThreadBox(props: GitHubThreadBoxProps) {
  const { thread, showPath, pathHref, focused, added, roundOf, onAdd, picked = false, onPick } = props
  const [first, ...replies] = thread.comments
  if (!first) return null
  const range = thread.line === null ? null : lineRange({ ...thread, line: thread.line })
  const place = (
    <code>
      {thread.path}
      {thread.line !== null && `:${range ?? thread.line}`}
    </code>
  )
  return (
    <article className={`comment comment-github ${focused ? 'comment-focused' : ''}`}>
      <header className="comment-header">
        <div className="comment-meta">
          {onPick && !added && (
            <input
              type="checkbox"
              className="comment-pick"
              checked={picked}
              onChange={(e) => onPick(e.target.checked)}
              aria-label={`Pick the thread of ${first.author} on ${thread.path}`}
            />
          )}
          <MarkGithubIcon size={16} />
          <strong>{first.author}</strong>
          <span>
            commented {timeAgo(first.createdAt)}
            {showPath ? (
              <>
                {' on '}
                {pathHref ? <a href={pathHref} title={`Show ${thread.path} in the diff`}>{place}</a> : place}
              </>
            ) : (
              range && ` on lines ${range}`
            )}
          </span>
          {thread.outdated && <span className="label">Outdated</span>}
          {added &&
            (added.runId === null ? (
              <span className="label label-attention">Pending</span>
            ) : (
              <span className="label">Round {roundOf(added.runId)}</span>
            ))}
        </div>
        <a className="comment-github-link" href={first.url} target="_blank" rel="noreferrer">
          View on GitHub
        </a>
      </header>
      <div className="comment-body markdown"><Markdown>{first.body}</Markdown></div>
      {replies.map((reply) => (
        <div key={reply.id} className="comment-reply">
          <div className="comment-meta">
            <strong>{reply.author}</strong>
            <span>replied {timeAgo(reply.createdAt)}</span>
          </div>
          <div className="markdown"><Markdown>{reply.body}</Markdown></div>
        </div>
      ))}
      {!added && onAdd && (
        <footer className="comment-actions">
          <button className="btn btn-sm" onClick={onAdd}>
            <HubotIcon size={16} />
            Add to next round
          </button>
        </footer>
      )}
    </article>
  )
}

const ACTION_LABELS: Record<ReplyAction, ReactNode> = {
  changed: <span className="label label-success">Changed</span>,
  no_change: <span className="label">No change</span>,
  declined: <span className="label label-attention">Declined</span>,
}

/** `blocker` says why the reply cannot be posted yet; `onPost` posts the reviewer's text. */
export type GitHubReply = { blocker: string | undefined; onPost: (body: string) => Promise<void> }

function AgentReply({ reply, github }: { reply: CommentReply; github: GitHubReply | undefined }) {
  const [composing, setComposing] = useState(false)
  const [draft, setDraft] = useState<string | null>(null)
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
      {reply.githubReplyUrl ? (
        <a className="comment-github-reply" href={reply.githubReplyUrl} target="_blank" rel="noreferrer">
          <MarkGithubIcon size={16} />
          Replied on GitHub
          <LinkExternalIcon size={12} />
        </a>
      ) : (
        github &&
        (composing ? (
          <div className="comment-github-composer">
            <Composer
              range={null}
              initialBody={draft ?? draftGitHubReply(reply)}
              onBody={setDraft}
              onSubmit={async (body) => {
                await github.onPost(body)
                setComposing(false)
              }}
              onCancel={() => setComposing(false)}
              placeholder="Reply on GitHub"
              submitLabel="Post reply"
              submittingLabel="Posting…"
            />
          </div>
        ) : (
          <div className="comment-actions">
            <button
              className="btn btn-sm"
              disabled={!!github.blocker}
              title={github.blocker}
              onClick={() => setComposing(true)}
            >
              <ReplyIcon size={16} />
              Reply on GitHub
            </button>
          </div>
        ))
      )}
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
  placeholder?: string
  submitLabel?: string
  submittingLabel?: string
}

export function Composer(props: ComposerProps) {
  const { range, initialBody, onBody, onSubmit, onCancel } = props
  const { placeholder = 'Leave a comment for the agent', submitLabel = 'Add comment', submittingLabel = 'Adding…' } = props
  const [body, setBody] = useState(initialBody)
  const [saving, setSaving] = useState(false)
  const textarea = useRef<HTMLTextAreaElement>(null)

  // The diff view attaches the composer to the page a few frames after it mounts; focus() does nothing before.
  useEffect(() => {
    let frames = 0
    let frame = requestAnimationFrame(function focus() {
      const el = textarea.current
      if (el?.isConnected && el.getClientRects().length > 0) {
        el.focus()
        el.setSelectionRange(el.value.length, el.value.length)
      }
      else if (frames++ < 30) frame = requestAnimationFrame(focus)
    })
    return () => cancelAnimationFrame(frame)
  }, [])

  async function submit() {
    if (!body.trim() || saving) return
    setSaving(true)
    try {
      await onSubmit(body)
    } catch (e) {
      toast((e as Error).message)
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
        placeholder={placeholder}
        aria-label="Comment"
      />
      <div className="composer-actions">
        <span className="composer-hint">⌘↵ to {submitLabel.toLowerCase()} · Esc to cancel</span>
        <button className="btn" onClick={onCancel}>Cancel</button>
        <button className="btn btn-primary" disabled={saving || !body.trim()} onClick={submit}>
          {saving ? submittingLabel : submitLabel}
        </button>
      </div>
    </div>
  )
}
