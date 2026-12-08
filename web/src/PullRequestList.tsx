import type { PullRequest } from '@kaizen/server/types'
import { useEffect, useState, type FormEvent } from 'react'
import { api } from './api.ts'

export function PullRequestList() {
  const [prs, setPrs] = useState<PullRequest[]>([])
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
    } finally {
      setAdding(false)
    }
  }

  return (
    <section className="list">
      <form onSubmit={add} className="add-pr">
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://github.com/owner/repo/pull/123"
          aria-label="Pull request URL"
          autoFocus
        />
        <button disabled={adding || !url}>{adding ? 'Opening…' : 'Open'}</button>
      </form>
      {error && <p className="error">{error}</p>}
      <ul>
        {prs.map((pr) => (
          <li key={pr.id}>
            <a href={`#/prs/${pr.id}`}>
              <span className="pr-ref">{pr.owner}/{pr.repo}#{pr.number}</span>
              <span className="pr-title">{pr.title}</span>
              {pr.isDraft && <span className="badge">draft</span>}
            </a>
          </li>
        ))}
      </ul>
    </section>
  )
}
