import type {
  AgentRun,
  DiffLine,
  FileDiff,
  NewReviewComment,
  PullRequestDetail,
  Repo,
  ReviewComment,
  Side,
} from '@kaizen/server/types'
import { Fragment, useCallback, useEffect, useState, type KeyboardEvent } from 'react'
import { AgentPanel } from './AgentPanel.tsx'
import { api } from './api.ts'

type Anchor = { path: string; side: Side; line: number }

function anchorOf(path: string, line: DiffLine): Anchor {
  return line.kind === 'del'
    ? { path, side: 'old', line: line.oldLine! }
    : { path, side: 'new', line: line.newLine! }
}

function anchorKey({ path, side, line }: Anchor): string {
  return `${path}:${side}:${line}`
}

export function PullRequestView({ id }: { id: number }) {
  const [detail, setDetail] = useState<PullRequestDetail | null>(null)
  const [comments, setComments] = useState<ReviewComment[]>([])
  const [repo, setRepo] = useState<Repo | null>(null)
  const [runs, setRuns] = useState<AgentRun[]>([])
  const [composing, setComposing] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setDetail(null)
    setError(null)
    api.getPullRequest(id).then(
      (d) => {
        setDetail(d)
        setComments(d.comments)
        setRepo(d.repo)
        setRuns(d.runs)
      },
      (e: Error) => setError(e.message),
    )
  }, [id])

  const refreshRuns = useCallback(() => {
    api.listRuns(id).then(setRuns)
    api.listComments(id).then(setComments)
  }, [id])

  if (error) return <p className="error">{error}</p>
  if (!detail) return <p className="muted">Loading…</p>

  async function addComment(comment: NewReviewComment) {
    const saved = await api.addComment(id, comment)
    setComments((cs) => [...cs, saved])
    setComposing(null)
  }

  async function removeComment(commentId: number) {
    await api.deleteComment(commentId)
    setComments((cs) => cs.filter((c) => c.id !== commentId))
  }

  const byAnchor = Map.groupBy(comments, (c) => anchorKey(c))
  const { pr, files } = detail

  return (
    <section>
      <div className="pr-header">
        <h1>{pr.title}</h1>
        <p className="muted">
          <a href={pr.url} target="_blank" rel="noreferrer">{pr.owner}/{pr.repo}#{pr.number}</a>
          {' · '}{pr.author} · {pr.headRef} → {pr.baseRef} · {pr.headSha.slice(0, 7)}
          {' · '}{comments.length} {comments.length === 1 ? 'comment' : 'comments'}
          {pr.isDraft && <span className="badge">draft</span>}
        </p>
      </div>
      <AgentPanel
        pr={pr}
        repo={repo}
        runs={runs}
        unsent={comments.filter((c) => c.runId === null).length}
        onRepoSaved={setRepo}
        onRunsChanged={refreshRuns}
      />
      {files.map((file) => (
        <FileView
          key={file.path}
          file={file}
          byAnchor={byAnchor}
          composing={composing}
          onCompose={setComposing}
          onSubmit={addComment}
          onDelete={removeComment}
        />
      ))}
    </section>
  )
}

type FileViewProps = {
  file: FileDiff
  byAnchor: Map<string, ReviewComment[]>
  composing: string | null
  onCompose: (key: string | null) => void
  onSubmit: (comment: NewReviewComment) => Promise<void>
  onDelete: (id: number) => Promise<void>
}

function FileView({ file, byAnchor, composing, onCompose, onSubmit, onDelete }: FileViewProps) {
  return (
    <article className="file">
      <header>
        <span className={`status status-${file.status}`}>{file.status}</span>
        {file.status === 'renamed' ? `${file.oldPath} → ${file.path}` : file.path}
      </header>
      {file.binary && <p className="muted pad">Binary file</p>}
      <table className="diff">
        <tbody>
          {file.hunks.map((hunk) => (
            <Fragment key={hunk.header}>
              <tr className="hunk">
                <td colSpan={3}>{hunk.header}</td>
              </tr>
              {hunk.lines.map((line, i) => {
                const anchor = anchorOf(file.path, line)
                const key = anchorKey(anchor)
                const threads = byAnchor.get(key) ?? []
                return (
                  <Fragment key={i}>
                    <tr className={`line ${line.kind}`}>
                      <td className="num" onClick={() => onCompose(key)} title="Comment on this line">
                        {line.oldLine}
                      </td>
                      <td className="num" onClick={() => onCompose(key)} title="Comment on this line">
                        {line.newLine}
                      </td>
                      <td className="code">{line.text}</td>
                    </tr>
                    {threads.map((c) => (
                      <tr key={c.id} className="comment-row">
                        <td colSpan={3}>
                          <div className="comment">
                            <p>{c.body}</p>
                            {c.runId === null ? (
                              <button className="link" onClick={() => onDelete(c.id)}>Delete</button>
                            ) : (
                              <span className="badge">sent to run #{c.runId}</span>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                    {composing === key && (
                      <tr className="comment-row">
                        <td colSpan={3}>
                          <Composer
                            onSubmit={(body) => onSubmit({ ...anchor, body })}
                            onCancel={() => onCompose(null)}
                          />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </Fragment>
          ))}
        </tbody>
      </table>
    </article>
  )
}

function Composer({ onSubmit, onCancel }: { onSubmit: (body: string) => Promise<void>; onCancel: () => void }) {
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
    <div className="composer">
      <textarea
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Leave a comment for the agent (⌘↵ to save, Esc to cancel)"
        aria-label="Comment"
        autoFocus
      />
      {error && <p className="error">{error}</p>}
      <div className="composer-actions">
        <button className="link" onClick={onCancel}>Cancel</button>
        <button disabled={saving || !body.trim()} onClick={submit}>Comment</button>
      </div>
    </div>
  )
}
