import type { PullRequest } from '@kaizen/server/types'
import { GitPullRequestIcon } from '@primer/octicons-react'
import { useEffect, useState, type FormEvent } from 'react'
import { api } from './api.ts'
import { PullRequestStateIcon } from './PullRequestState.tsx'
import { timeAgo } from './time.ts'

export function PullRequestList() {
  const [prs, setPrs] = useState<PullRequest[] | null>(null)
  const [url, setUrl] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)

  useEffect(() => {
    api.listPullRequests().then(setPrs, (e: Error) => setError(e.message))
  }, [])

  async function add(event: FormEvent) {
    event.preventDefault()
    setAdding(true)
    setError(null)
    try {
      const pr = await api.addPullRequest(url)
      location.hash = `#/prs/${pr.id}`
    } catch (e) {
      setError((e as Error).message)
      setAdding(false)
    }
  }

  return (
    <section>
      <form onSubmit={add} className="toolbar">
        <input
          className="form-control"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="Paste a GitHub pull request URL"
          aria-label="Pull request URL"
          autoFocus
        />
        <button className="btn btn-primary" disabled={adding || !url.trim()}>
          {adding ? 'Opening…' : 'Open pull request'}
        </button>
      </form>
      {error && <p className="flash flash-danger">{error}</p>}

      <div className="box">
        <div className="box-header">
          <GitPullRequestIcon size={16} />
          {prs ? `${prs.length} ${prs.length === 1 ? 'pull request' : 'pull requests'}` : 'Pull requests'}
        </div>
        {prs?.length === 0 && (
          <div className="box-empty">
            <GitPullRequestIcon size={24} />
            <h2>No pull requests yet</h2>
            <p className="muted">Paste a pull request URL above to review it here. Your comments stay on this machine.</p>
          </div>
        )}
        {prs === null && !error && (
          <div className="box-row" aria-busy="true">
            <div className="skeleton skeleton-row" />
          </div>
        )}
        {prs?.map((pr) => (
          <div key={pr.id} className="box-row pr-row">
            <span className="pr-row-icon">
              <PullRequestStateIcon pr={pr} />
            </span>
            <div>
              <a href={`#/prs/${pr.id}`} className="pr-row-title">{pr.title}</a>
              {pr.isDraft && <span className="label">Draft</span>}
              <p className="pr-row-meta">
                {pr.owner}/{pr.repo}#{pr.number} by {pr.author} · {pr.headRef} · last opened {timeAgo(pr.updatedAt)}
              </p>
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}
