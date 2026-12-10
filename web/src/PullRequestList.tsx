import type { PullRequest, PullRequestPage, Workspace } from '@kaizen/server/types'
import { ArchiveIcon, GitPullRequestIcon, SearchIcon, UndoIcon } from '@primer/octicons-react'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api } from './api.ts'
import { PullRequestStateIcon } from './PullRequestState.tsx'
import { timeAgo } from './time.ts'
import { toast } from './toast.ts'

function listHref(archived: boolean, page = 1, search = ''): string {
  const query = [archived && 'archived', search.trim() && `q=${encodeURIComponent(search)}`, page > 1 && `page=${page}`]
    .filter(Boolean)
    .join('&')
  return query ? `#/kaizen?${query}` : '#/kaizen'
}

/** `search` with `key:value` in place of its other `key:` terms. */
function withQualifier(search: string, key: string, value: string): string {
  const others = search.split(/\s+/).filter((term) => term && !term.toLowerCase().startsWith(`${key}:`))
  return [...others, `${key}:${value}`].join(' ')
}

/** The pages to link to: the first, the last and two either side of `page`; null marks a gap. */
function pageLinks(page: number, last: number): (number | null)[] {
  const links: (number | null)[] = []
  for (let n = 1; n <= last; n++) {
    if (n === 1 || n === last || Math.abs(n - page) <= 2) links.push(n)
    else if (links.at(-1) !== null) links.push(null)
  }
  return links
}

/** `search` filters both tabs, in the syntax of the server's `searchCondition`. */
export function PullRequestList({
  archived,
  page,
  search,
  workspace,
}: {
  archived: boolean
  page: number
  search: string
  workspace: Workspace
}) {
  const [list, setList] = useState<PullRequestPage | null>(null)
  const [filter, setFilter] = useState(search)
  const [shownSearch, setShownSearch] = useState(search)
  if (search !== shownSearch) {
    setShownSearch(search)
    setFilter(search)
  }
  const [url, setUrl] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [reload, setReload] = useState(0)
  const loaded = useRef(false)

  useEffect(() => {
    let current = true
    api.listPullRequests(archived, page, search, workspace).then(
      (next) => {
        if (!current) return
        const last = Math.max(1, Math.ceil((archived ? next.archived : next.active) / next.pageSize))
        if (page > last) location.replace(listHref(archived, last, search))
        else {
          loaded.current = true
          setList(next)
        }
      },
      (e: Error) => {
        if (!current) return
        if (loaded.current) toast(e.message)
        else setError(e.message)
      },
    )
    return () => {
      current = false
    }
  }, [archived, page, search, workspace, reload])

  async function add(event: FormEvent) {
    event.preventDefault()
    setAdding(true)
    try {
      const pr = await api.addPullRequest(url)
      location.hash = `#/prs/${pr.id}`
    } catch (e) {
      toast((e as Error).message)
      setAdding(false)
    }
  }

  async function toggleArchived(pr: PullRequest) {
    const archive = !pr.archivedAt
    setList((l) =>
      l && {
        ...l,
        prs: l.prs.filter((p) => p.id !== pr.id),
        active: l.active + (archive ? -1 : 1),
        archived: l.archived + (archive ? 1 : -1),
      },
    )
    try {
      await api.setArchived(pr.id, archive)
    } catch (e) {
      toast((e as Error).message)
    }
    setReload((n) => n + 1)
  }

  function changeFilter(next: string) {
    setFilter(next)
    location.replace(listHref(archived, 1, next))
  }

  const lastPage = list ? Math.ceil((archived ? list.archived : list.active) / list.pageSize) : 1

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
        <nav className="box-header list-tabs" aria-label="Pull requests">
          <a className="list-tab" href={listHref(false, 1, search)} aria-current={archived ? undefined : 'page'}>
            <GitPullRequestIcon size={16} />
            {list ? list.active : ''} Active
          </a>
          <a className="list-tab" href={listHref(true, 1, search)} aria-current={archived ? 'page' : undefined}>
            <ArchiveIcon size={16} />
            {list ? list.archived : ''} Archived
          </a>
          <label className="list-filter">
            <SearchIcon size={16} />
            <input
              type="search"
              className="form-control"
              value={filter}
              onChange={(e) => changeFilter(e.target.value)}
              placeholder="Filter: repo:owner/name author:login is:open"
              aria-label="Filter pull requests"
              spellCheck={false}
            />
          </label>
        </nav>
        {list?.prs.length === 0 && search.trim() && (
          <div className="box-empty">
            <SearchIcon size={24} />
            <h2>No {archived ? 'archived' : 'active'} pull requests match</h2>
            <p className="muted">
              Search by <code>repo:</code>, <code>owner:</code>, <code>author:</code>, <code>is:open</code>,{' '}
              <code>is:merged</code>, <code>is:draft</code>, <code>#number</code> or words in the title.{' '}
              <a href={listHref(archived)}>Clear the filter</a>
            </p>
          </div>
        )}
        {list?.prs.length === 0 && !search.trim() && (
          <div className="box-empty">
            {archived ? <ArchiveIcon size={24} /> : <GitPullRequestIcon size={24} />}
            <h2>{archived ? 'No archived pull requests' : list.archived ? 'No active pull requests' : 'No pull requests yet'}</h2>
            <p className="muted">
              {archived
                ? 'Archive a pull request you are done with to move it here. Its comments and rounds stay.'
                : 'Paste a pull request URL above to review it here. Your comments stay on this machine.'}
            </p>
          </div>
        )}
        {!list && !error && (
          <div className="box-row" aria-busy="true">
            <div className="skeleton skeleton-row" />
          </div>
        )}
        {list?.prs.map((pr) => (
          <div key={pr.id} className="box-row pr-row">
            <span className="pr-row-icon">
              <PullRequestStateIcon pr={pr} />
            </span>
            <div className="pr-row-main">
              <a href={`#/prs/${pr.id}`} className="pr-row-title">{pr.title}</a>
              {pr.isDraft && <span className="label">Draft</span>}
              <p className="pr-row-meta">
                <a href={listHref(archived, 1, withQualifier(search, 'repo', `${pr.owner}/${pr.repo}`))}>
                  {pr.owner}/{pr.repo}
                </a>
                #{pr.number} by{' '}
                <a href={listHref(archived, 1, withQualifier(search, 'author', pr.author))}>{pr.author}</a> · {pr.headRef} · last opened {timeAgo(pr.updatedAt)}
                {pr.archivedAt && ` · archived ${timeAgo(pr.archivedAt)}`}
              </p>
            </div>
            <button
              className="btn btn-sm btn-invisible pr-row-action"
              onClick={() => toggleArchived(pr)}
              aria-label={`${pr.archivedAt ? 'Unarchive' : 'Archive'} ${pr.owner}/${pr.repo}#${pr.number}`}
              title={pr.archivedAt ? 'Unarchive' : 'Archive'}
            >
              {pr.archivedAt ? <UndoIcon size={16} /> : <ArchiveIcon size={16} />}
            </button>
          </div>
        ))}
      </div>

      {lastPage > 1 && (
        <nav className="pagination" aria-label="Pages">
          {page > 1 ? <a href={listHref(archived, page - 1, search)} rel="prev">‹ Previous</a> : <span aria-disabled="true">‹ Previous</span>}
          {pageLinks(page, lastPage).map((n, i) =>
            n === null ? (
              <span key={`gap${i}`} className="pagination-gap">…</span>
            ) : (
              <a key={n} href={listHref(archived, n, search)} aria-current={n === page ? 'page' : undefined}>{n}</a>
            ),
          )}
          {page < lastPage ? <a href={listHref(archived, page + 1, search)} rel="next">Next ›</a> : <span aria-disabled="true">Next ›</span>}
        </nav>
      )}
    </section>
  )
}
