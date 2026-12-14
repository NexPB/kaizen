import type { CommentReply, GitHubThread, ReplyAction, ReviewComment } from '@kaizen/server/types'
import {
  CommentIcon,
  HubotIcon,
  LinkExternalIcon,
  MarkGithubIcon,
  PaintbrushIcon,
  PencilIcon,
  QuestionIcon,
  ReplyIcon,
  TrashIcon,
  TriangleDownIcon,
  type Icon,
} from '@primer/octicons-react'
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Menu } from './ActionMenu.tsx'
import { KINDS, splitKind, withKind } from './kinds.ts'
import { lineRange } from './lines.ts'
import { Markdown } from './Markdown.tsx'
import { draftGitHubReply, quoteAgentReply } from './thread.ts'
import { timeAgo } from './time.ts'
import { toast } from './toast.ts'

/**
 * `roundOf` shows which round a comment belongs to; leave it out where the round is already on screen.
 * `locationHref` shows the comment's file and line, linked to the diff it was made on.
 * The agent's reply to the comment shows under it in the same box.
 * `githubReply` lets the reviewer post that reply to the GitHub thread the comment was made from.
 * `onFollowUp` saves a new pending comment on the same lines, to answer the reply in the next round.
 * `onDelete` and `onEdit` show on a comment not sent yet.
 */
type CommentBoxProps = {
  comment: ReviewComment
  roundOf?: (runId: number) => number
  locationHref?: string
  focused?: boolean
  githubReply?: GitHubReply
  onFollowUp?: (body: string) => Promise<void>
  onDelete?: (id: number) => void
  onEdit?: (id: number, body: string) => Promise<void>
}

export function CommentBox(props: CommentBoxProps) {
  const { comment, roundOf, locationHref, focused, githubReply, onFollowUp, onDelete, onEdit } = props
  const [editing, setEditing] = useState(false)
  const { reply } = comment
  const file = comment.path.split('/').pop()
  const range = lineRange(comment)
  const { kind, rest } = splitKind(comment.body)
  return (
    <article id={`comment-${comment.id}`} className={`comment ${focused ? 'comment-focused' : ''}`}>
      <header className="comment-header">
        <div className="comment-meta">
          <strong>You</strong>
          <span>
            commented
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
        <div className="comment-header-end">
          {kind && <KindBadge kind={kind} />}
          <span className="comment-time">{timeAgo(comment.createdAt)}</span>
          {onEdit && comment.runId === null && !editing && (
            <button className="btn btn-invisible btn-sm" onClick={() => setEditing(true)} aria-label="Edit comment">
              <PencilIcon size={16} />
            </button>
          )}
          {onDelete && comment.runId === null && (
            <button
              className="btn btn-invisible btn-sm btn-danger-invisible"
              onClick={() => onDelete(comment.id)}
              aria-label="Delete comment"
            >
              <TrashIcon size={16} />
            </button>
          )}
        </div>
      </header>
      {editing && onEdit ? (
        <div className="comment-body">
          <Composer
            range={null}
            initialBody={comment.body}
            onBody={ignore}
            onSubmit={async (body) => {
              await onEdit(comment.id, body)
              setEditing(false)
            }}
            onCancel={() => setEditing(false)}
            submitLabel="Update comment"
            submittingLabel="Updating…"
            kinds
          />
        </div>
      ) : (
        <div className="comment-body markdown"><Markdown>{rest}</Markdown></div>
      )}
      {reply && (
        <AgentReply reply={reply} github={comment.githubThreadId ? githubReply : undefined} onFollowUp={onFollowUp} />
      )}
    </article>
  )
}

const ignore = () => {}

// `codestyle` is the tag typed by hand before the kind buttons existed.
const KIND_ICONS: Record<string, { Icon: Icon; name: string }> = {
  question: { Icon: QuestionIcon, name: 'Question' },
  nit: { Icon: PaintbrushIcon, name: 'Nit' },
  codestyle: { Icon: PaintbrushIcon, name: 'Code style' },
  change: { Icon: PencilIcon, name: 'Change' },
}

const PLAIN_KIND = { Icon: CommentIcon, name: 'Comment' }

function KindBadge({ kind }: { kind: string }) {
  const known = KIND_ICONS[kind]
  if (!known) return <span className="label">{kind}</span>
  return (
    <span className="comment-kind" role="img" aria-label={known.name} title={known.name}>
      <known.Icon size={16} />
    </span>
  )
}

/**
 * A review thread from GitHub, read-only: its first comment heads the box and the replies follow.
 * `added` is the comment made from the thread; without it, `onAdd` offers to make one and `onPick` shows a checkbox.
 * `showPath` names the file, linked to `pathHref` when given; `showCommit` names the lines and the commit they are on.
 * `fold` shows a resolved thread as its header alone until the reviewer opens it, unless it is `focused`.
 */
type GitHubThreadBoxProps = {
  thread: GitHubThread
  showPath?: boolean
  showCommit?: boolean
  pathHref?: string
  focused?: boolean
  fold?: boolean
  added: ReviewComment | undefined
  roundOf: (runId: number) => number
  onAdd: (() => void) | undefined
  picked?: boolean
  onPick?: (picked: boolean) => void
}

export function GitHubThreadBox(props: GitHubThreadBoxProps) {
  const { thread, showPath, showCommit, pathHref, focused, fold = false, added, roundOf, onAdd, picked = false, onPick } = props
  const foldable = fold && thread.resolved
  const [folded, setFolded] = useState(foldable && !focused)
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
    <article className={`comment comment-github ${focused ? 'comment-focused' : ''} ${folded ? 'comment-folded' : ''}`}>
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
            ) : showCommit && thread.line !== null ? (
              <>
                {` on ${range ? `lines ${range}` : `line ${thread.line}`}`}
                {thread.commitSha && <> at <code>{thread.commitSha.slice(0, 7)}</code></>}
              </>
            ) : (
              range && ` on lines ${range}`
            )}
          </span>
          {thread.outdated && <span className="label">Outdated</span>}
          {thread.resolved && <span className="label label-done">Resolved</span>}
          {added &&
            (added.runId === null ? (
              <span className="label label-attention">Pending</span>
            ) : (
              <span className="label">Round {roundOf(added.runId)}</span>
            ))}
        </div>
        <div className="comment-header-end">
          {foldable && (
            <button className="btn btn-invisible btn-sm" aria-expanded={!folded} onClick={() => setFolded(!folded)}>
              {folded ? 'Show' : 'Hide'}
            </button>
          )}
          <a className="comment-github-link" href={first.url} target="_blank" rel="noreferrer">
            View on GitHub
          </a>
        </div>
      </header>
      {!folded && (
        <>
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
        </>
      )}
      {!folded && !added && onAdd && (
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

type AgentReplyProps = {
  reply: CommentReply
  github: GitHubReply | undefined
  onFollowUp: ((body: string) => Promise<void>) | undefined
}

function AgentReply({ reply, github, onFollowUp }: AgentReplyProps) {
  const [composing, setComposing] = useState(false)
  const [following, setFollowing] = useState(false)
  const [draft, setDraft] = useState<string | null>(null)
  const canReply = !!github && !reply.githubReplyUrl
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
      {reply.githubReplyUrl && (
        <a className="comment-github-reply" href={reply.githubReplyUrl} target="_blank" rel="noreferrer">
          <MarkGithubIcon size={16} />
          Replied on GitHub
          <LinkExternalIcon size={12} />
        </a>
      )}
      {composing && github && (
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
      )}
      {following && onFollowUp && (
        <div className="comment-github-composer">
          <Composer
            range={null}
            initialBody={quoteAgentReply(reply)}
            onBody={() => {}}
            onSubmit={async (body) => {
              await onFollowUp(body)
              setFollowing(false)
            }}
            onCancel={() => setFollowing(false)}
            submitLabel="Add follow-up"
            kinds
          />
        </div>
      )}
      {!composing && !following && (canReply || onFollowUp) && (
        <div className="comment-actions">
          {github && !reply.githubReplyUrl && (
            <button
              className="btn btn-sm"
              disabled={!!github.blocker}
              title={github.blocker}
              onClick={() => setComposing(true)}
            >
              <ReplyIcon size={16} />
              Reply on GitHub
            </button>
          )}
          {onFollowUp && (
            <button
              className="btn btn-sm"
              title="Add a comment on the same lines to the next round"
              onClick={() => setFollowing(true)}
            >
              <CommentIcon size={16} />
              Follow up
            </button>
          )}
        </div>
      )}
    </div>
  )
}

// The parent owns `body` so the draft survives the composer moving when the range's last line changes.
/**
 * `initialBody` fills the box when it mounts; `onBody` reports each edit, so a later mount can restore it.
 * `kinds` offers buttons that tag the comment with one of `KINDS`.
 */
type ComposerProps = {
  range: string | null
  initialBody: string
  onBody: (body: string) => void
  onSubmit: (body: string) => Promise<void>
  onCancel: () => void
  placeholder?: string
  submitLabel?: string
  submittingLabel?: string
  kinds?: boolean
}

export function Composer(props: ComposerProps) {
  const { range, initialBody, onBody, onSubmit, onCancel, kinds = false } = props
  const { placeholder = 'Leave a comment for the agent', submitLabel = 'Add comment', submittingLabel = 'Adding…' } = props
  const [initial] = useState(() => {
    const split = splitKind(initialBody)
    return kinds && KINDS.some((k) => k === split.kind) ? split : { kind: null, rest: initialBody }
  })
  // The kind's tag stays out of the textarea; it is put back in front of the body on submit.
  const [kind, setKind] = useState<string | null>(initial.kind)
  const [body, setBody] = useState(initial.rest)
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
      await onSubmit(withKind(kind, body))
    } catch (e) {
      toast((e as Error).message)
      setSaving(false)
    }
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) submit()
    if (event.key === 'Escape') onCancel()
  }

  function pickKind(picked: string | null) {
    setKind(picked)
    onBody(withKind(picked, body))
    textarea.current?.focus()
  }

  const picked = kind ? KIND_ICONS[kind]! : PLAIN_KIND

  return (
    <div>
      {kinds ? (
        <div className="composer-range">
          <Menu
            label={`Kind of comment: ${picked.name}`}
            title="Kind of comment"
            className="btn-sm"
            align="left"
            items={[null, ...KINDS].map((k) => {
              const { Icon, name } = k ? KIND_ICONS[k]! : PLAIN_KIND
              return { label: name, icon: <Icon size={16} />, checked: kind === k, onSelect: () => pickKind(k) }
            })}
          >
            <picked.Icon size={16} />
            {picked.name}
            <TriangleDownIcon size={16} />
          </Menu>
          {range && <span>on lines {range}</span>}
        </div>
      ) : (
        range && <p className="composer-range">Commenting on lines {range}</p>
      )}
      <textarea
        className="form-control"
        value={body}
        onChange={(e) => {
          setBody(e.target.value)
          onBody(withKind(kind, e.target.value))
        }}
        onKeyDown={onKeyDown}
        ref={textarea}
        placeholder={placeholder}
        aria-label="Comment"
      />
      <div className="composer-actions">
        <button className="btn" title="Cancel (Esc)" aria-keyshortcuts="Escape" onClick={onCancel}>Cancel</button>
        <button
          className="btn btn-primary"
          title={`${submitLabel} (⌘↵)`}
          aria-keyshortcuts="Meta+Enter Control+Enter"
          disabled={saving || !body.trim()}
          onClick={submit}
        >
          {saving ? submittingLabel : submitLabel}
        </button>
      </div>
    </div>
  )
}
