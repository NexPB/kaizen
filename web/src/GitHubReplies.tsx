import type { AgentRun, CommentReply, ReviewComment } from '@kaizen/server/types'
import { MarkGithubIcon } from '@primer/octicons-react'
import { useState } from 'react'
import { api } from './api.ts'
import { lineRange } from './lines.ts'
import { draftGitHubReply } from './thread.ts'
import { toast } from './toast.ts'

/**
 * Offers to post, in one go, the agent's replies to comments made from the `unresolved` GitHub threads (their IDs)
 * that are not on GitHub yet. Renders nothing until `run` is pushed. `onPosted` receives each reply once it is posted.
 */
type Props = {
  run: AgentRun
  comments: ReviewComment[]
  replies: CommentReply[]
  unresolved: Set<string>
  onPosted: (reply: CommentReply) => void
}

export function GitHubReplies({ run, comments, replies, unresolved, onPosted }: Props) {
  const [open, setOpen] = useState(false)
  const [drafts, setDrafts] = useState<Record<number, string>>({})
  const [skipped, setSkipped] = useState<Set<number>>(() => new Set())
  const [posting, setPosting] = useState(false)
  const fromThread = new Map(comments.filter((c) => c.githubThreadId && unresolved.has(c.githubThreadId)).map((c) => [c.id, c]))
  const unposted = replies.filter((r) => r.githubReplyUrl === null && fromThread.has(r.commentId))
  if (run.outcome !== 'pushed' || unposted.length === 0) return null

  const bodyOf = (r: CommentReply) => drafts[r.commentId] ?? draftGitHubReply(r)
  const chosen = unposted.filter((r) => !skipped.has(r.commentId) && bodyOf(r).trim())
  const threads = `${unposted.length} thread${unposted.length === 1 ? '' : 's'}`

  function toggle(commentId: number, post: boolean) {
    setSkipped((s) => {
      const next = new Set(s)
      if (post) next.delete(commentId)
      else next.add(commentId)
      return next
    })
  }

  async function post() {
    setPosting(true)
    for (const r of chosen) {
      try {
        onPosted(await api.replyOnGitHub(run.id, r.commentId, bodyOf(r)))
      } catch (e) {
        toast((e as Error).message)
        break
      }
    }
    setPosting(false)
  }

  if (!open) {
    return (
      <div className="replies-prompt">
        <MarkGithubIcon size={16} />
        <span>
          {threads} on GitHub {unposted.length === 1 ? 'has' : 'have'} no reply from this round yet.
        </span>
        <button className="btn btn-sm" onClick={() => setOpen(true)}>Review replies</button>
      </div>
    )
  }

  return (
    <div className="box replies">
      <div className="box-header">
        <MarkGithubIcon size={16} />
        Reply to {threads} on GitHub
      </div>
      {unposted.map((r) => {
        const comment = fromThread.get(r.commentId)!
        const file = comment.path.split('/').pop()
        const lines = comment.line === null ? '' : `:${lineRange(comment) ?? comment.line}`
        const post = !skipped.has(r.commentId)
        return (
          <div key={r.commentId} className="box-row replies-item">
            <label className="replies-pick">
              <input type="checkbox" checked={post} disabled={posting} onChange={(e) => toggle(r.commentId, e.target.checked)} />
              <code title={comment.path}>{file}{lines}</code>
            </label>
            {post && (
              <textarea
                className="form-control"
                value={bodyOf(r)}
                disabled={posting}
                onChange={(e) => setDrafts((d) => ({ ...d, [r.commentId]: e.target.value }))}
                aria-label={`Reply on GitHub to the thread on ${comment.path}`}
              />
            )}
          </div>
        )
      })}
      <div className="box-row replies-actions">
        <button className="btn" disabled={posting} onClick={() => setOpen(false)}>Cancel</button>
        <button className="btn btn-primary" disabled={posting || chosen.length === 0} onClick={post}>
          {posting ? 'Posting…' : `Post ${chosen.length} ${chosen.length === 1 ? 'reply' : 'replies'}`}
        </button>
      </div>
    </div>
  )
}
