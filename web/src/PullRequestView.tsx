import type {
  AgentRun,
  NewReviewComment,
  PullRequestDetail,
  Repo,
  ReviewComment,
} from '@kaizen/server/types'
import { AlertIcon, FileDiffIcon, HubotIcon, IterationsIcon, LinkExternalIcon } from '@primer/octicons-react'
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { api } from './api.ts'
import type { Crumb } from './App.tsx'
import { FilesChanged } from './FilesChanged.tsx'
import { PullRequestStateLabel } from './PullRequestState.tsx'
import { Rounds } from './Rounds.tsx'

export type Tab = 'rounds' | 'files'

type Props = { id: number; tab: Tab; onCrumbs: (crumbs: Crumb[]) => void }

export function PullRequestView({ id, tab, onCrumbs }: Props) {
  const [detail, setDetail] = useState<PullRequestDetail | null>(null)
  const [comments, setComments] = useState<ReviewComment[]>([])
  const [repo, setRepo] = useState<Repo | null>(null)
  const [runs, setRuns] = useState<AgentRun[]>([])
  const [error, setError] = useState<string | null>(null)
  const [sendError, setSendError] = useState<string | null>(null)

  useEffect(() => {
    setDetail(null)
    setError(null)
    api.getPullRequest(id).then(
      (d) => {
        setDetail(d)
        setComments(d.comments)
        setRepo(d.repo)
        setRuns(d.runs)
        onCrumbs([{ label: `${d.pr.owner}/${d.pr.repo}` }, { label: `#${d.pr.number}`, href: `#/prs/${id}` }])
        document.title = `${d.pr.title} · #${d.pr.number} · Kaizen`
      },
      (e: Error) => setError(e.message),
    )
  }, [id, onCrumbs])

  const refresh = useCallback(() => {
    api.listRuns(id).then(setRuns)
    api.listComments(id).then(setComments)
  }, [id])

  if (error) {
    return (
      <p className="flash flash-danger">
        <AlertIcon size={16} />
        <span className="flash-message">{error}</span>
      </p>
    )
  }
  if (!detail) return <PullRequestSkeleton />

  const { pr, files } = detail
  const pending = comments.filter((c) => c.runId === null).length
  const running = runs.some((r) => r.status === 'running')
  const ascendingIds = runs.map((r) => r.id).reverse()
  const roundOf = (runId: number) => ascendingIds.indexOf(runId) + 1

  async function send() {
    setSendError(null)
    try {
      await api.startRun(id)
      refresh()
      location.hash = `#/prs/${id}`
    } catch (e) {
      setSendError((e as Error).message)
    }
  }

  async function addComment(comment: NewReviewComment) {
    const saved = await api.addComment(id, comment)
    setComments((cs) => [...cs, saved])
  }

  async function deleteComment(commentId: number) {
    await api.deleteComment(commentId)
    setComments((cs) => cs.filter((c) => c.id !== commentId))
  }

  const sendBlocker = !repo
    ? 'Set a local clone first'
    : running
      ? 'An agent is already working on this pull request'
      : pending === 0
        ? 'Add comments in Files changed first'
        : undefined

  return (
    <section>
      <header className="pr-header">
        <div className="pr-title-row">
          <h1 className="pr-title">
            {pr.title} <span className="muted">#{pr.number}</span>
          </h1>
          <a className="btn btn-sm" href={pr.url} target="_blank" rel="noreferrer">
            Open on GitHub <LinkExternalIcon size={16} />
          </a>
        </div>
        <div className="pr-meta">
          <PullRequestStateLabel pr={pr} />
          <span>
            <strong>{pr.author}</strong> wants to merge into <span className="ref">{pr.baseRef}</span> from{' '}
            <span className="ref">{pr.headRef}</span>
          </span>
        </div>
      </header>

      {!repo && <RepoSetup owner={pr.owner} repo={pr.repo} onSaved={setRepo} />}
      {sendError && (
        <p className="flash flash-danger">
          <AlertIcon size={16} />
          <span className="flash-message">{sendError}</span>
        </p>
      )}

      <nav className="tabs" aria-label="Pull request">
        <a className="tab" href={`#/prs/${id}`} aria-current={tab === 'rounds' ? 'page' : undefined}>
          <IterationsIcon size={16} /> Rounds <span className="counter">{runs.length + 1}</span>
        </a>
        <a className="tab" href={`#/prs/${id}/files`} aria-current={tab === 'files' ? 'page' : undefined}>
          <FileDiffIcon size={16} /> Files changed <span className="counter">{files.length}</span>
        </a>
        <div className="tabs-actions">
          <button className="btn btn-primary" disabled={!!sendBlocker} title={sendBlocker} onClick={send}>
            <HubotIcon size={16} />
            {running ? 'Agent working…' : pending > 0 ? `Send ${pending} pending to agent` : 'Send to agent'}
          </button>
        </div>
      </nav>

      {tab === 'rounds' ? (
        <Rounds
          prId={id}
          runs={runs}
          comments={comments}
          roundOf={roundOf}
          onDelete={deleteComment}
          onRunFinished={refresh}
        />
      ) : (
        <FilesChanged files={files} comments={comments} roundOf={roundOf} onAdd={addComment} onDelete={deleteComment} />
      )}
    </section>
  )
}

function RepoSetup({ owner, repo, onSaved }: { owner: string; repo: string; onSaved: (repo: Repo) => void }) {
  const [clonePath, setClonePath] = useState('')
  const [error, setError] = useState<string | null>(null)

  async function save(event: FormEvent) {
    event.preventDefault()
    setError(null)
    try {
      onSaved(await api.saveRepo(owner, repo, clonePath))
    } catch (e) {
      setError((e as Error).message)
    }
  }

  return (
    <form className="flash flash-attention" onSubmit={save}>
      <AlertIcon size={16} />
      <span className="flash-message">
        Agents work in a git worktree of your local clone of <strong>{owner}/{repo}</strong>.
      </span>
      <input
        className="form-control"
        value={clonePath}
        onChange={(e) => setClonePath(e.target.value)}
        placeholder={`~/code/${repo}`}
        aria-label={`Path to your local clone of ${owner}/${repo}`}
      />
      <button className="btn" disabled={!clonePath.trim()}>Save clone path</button>
      {error && <p className="inline-error">{error}</p>}
    </form>
  )
}

function PullRequestSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading pull request">
      <div className="skeleton skeleton-title" />
      <div className="skeleton skeleton-meta" />
      <div className="skeleton skeleton-file" />
    </div>
  )
}
