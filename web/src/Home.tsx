import { parsePullRequestUrl } from '@kaizen/server/prurl'
import type { Dashboard, DashboardSection, KaizenWaiting, Workspace } from '@kaizen/server/types'
import { EyeIcon, GitPullRequestIcon, InboxIcon, IterationsIcon, LinkExternalIcon, TasklistIcon } from '@primer/octicons-react'
import { useEffect, useState } from 'react'
import { api } from './api.ts'
import { needsYou } from './needs.ts'
import { NeedsYou } from './NeedsYou.tsx'
import { Plans, usePlans } from './Plans.tsx'
import { PullRequestList } from './PullRequestList.tsx'
import { PullRequestStateIcon } from './PullRequestState.tsx'
import { timeAgo } from './time.ts'
import { toast } from './toast.ts'

export type HomeTab = 'needs-you' | 'created' | 'review-requests' | 'kaizen' | 'plans'

const WORKSPACE_KEY = 'kaizen.workspace'
const dashboardKey = (workspace: Workspace) => `kaizen.dashboard.${workspace}`

// GitHub's search takes seconds, so the page renders the last answer at once and asks again behind it.
function lastDashboard(workspace: Workspace): Dashboard | null {
  try {
    return JSON.parse(localStorage.getItem(dashboardKey(workspace)) ?? 'null')
  } catch {
    return null
  }
}

function openHref(url: string): string {
  return `#/open?url=${encodeURIComponent(url)}`
}

const empty = {
  created: { title: 'No open pull requests', text: 'Pull requests you open on GitHub show here.' },
  'review-requests': { title: 'No review requests', text: 'Pull requests that ask for your review show here.' },
}

function Section({ section, tab }: { section: DashboardSection; tab: 'created' | 'review-requests' }) {
  return (
    <div className="box">
      <div className="box-header">
        <GitPullRequestIcon size={16} />
        {section.total} Open
        <a className="box-header-link" href={section.searchUrl} target="_blank" rel="noreferrer">
          View on GitHub <LinkExternalIcon size={16} />
        </a>
      </div>
      {section.prs.length === 0 && (
        <div className="box-empty">
          <GitPullRequestIcon size={24} />
          <h2>{empty[tab].title}</h2>
          <p className="muted">{empty[tab].text}</p>
        </div>
      )}
      {section.prs.map((pr) => (
        <div key={pr.url} className="box-row pr-row">
          <span className="pr-row-icon">
            <PullRequestStateIcon pr={pr} />
          </span>
          <div className="pr-row-main">
            <a href={pr.kaizenId === null ? openHref(pr.url) : `#/prs/${pr.kaizenId}`} className="pr-row-title">
              {pr.title}
            </a>
            {pr.isDraft && <span className="label">Draft</span>}
            <p className="pr-row-meta">
              {pr.owner}/{pr.repo}#{pr.number} by {pr.author} · {pr.headRef} · updated {timeAgo(pr.updatedAt)}
              {pr.kaizenId !== null && ' · in Kaizen'}
            </p>
          </div>
          <a
            className="btn btn-sm btn-invisible pr-row-action"
            href={pr.url}
            target="_blank"
            rel="noreferrer"
            aria-label={`Open ${pr.owner}/${pr.repo}#${pr.number} on GitHub`}
            title="Open on GitHub"
          >
            <LinkExternalIcon size={16} />
          </a>
        </div>
      ))}
      {section.total > section.prs.length && (
        <div className="box-row muted">
          Showing the {section.prs.length} last updated.{' '}
          <a href={section.searchUrl} target="_blank" rel="noreferrer">See all {section.total} on GitHub</a>
        </div>
      )}
    </div>
  )
}

/** The home page: what waits for the user, their open PRs on GitHub, and the PRs opened in Kaizen (`list`), in the workspace last picked. */
export function Home({ tab, list }: { tab: HomeTab; list: { archived: boolean; page: number; search: string } }) {
  const [workspace, setWorkspace] = useState<Workspace>(() =>
    localStorage.getItem(WORKSPACE_KEY) === 'personal' ? 'personal' : 'work',
  )
  const [dashboard, setDashboard] = useState(() => lastDashboard(workspace))
  const [error, setError] = useState<string | null>(null)
  const [waiting, setWaiting] = useState<KaizenWaiting | null>(null)

  function changeWorkspace(next: Workspace) {
    localStorage.setItem(WORKSPACE_KEY, next)
    setWorkspace(next)
    setDashboard(lastDashboard(next))
    setWaiting(null)
    setError(null)
  }

  useEffect(() => {
    let current = true
    const cached = lastDashboard(workspace) !== null
    api.getDashboard(workspace).then(
      (next) => {
        localStorage.setItem(dashboardKey(workspace), JSON.stringify(next))
        if (current) setDashboard(next)
      },
      (e: Error) => {
        if (!current) return
        if (cached) toast(`GitHub did not answer, so these are your pull requests as Kaizen last fetched them. ${e.message}`, 'attention')
        else setError(e.message)
      },
    )
    api.listWaiting(workspace).then(
      (next) => current && setWaiting(next),
      (e: Error) => current && setError(e.message),
    )
    return () => {
      current = false
    }
  }, [workspace])

  const section = tab === 'created' ? dashboard?.created : dashboard?.reviewRequested
  const plans = usePlans(workspace, tab === 'plans')
  const needs = waiting && needsYou(dashboard, waiting)

  return (
    <section>
      <nav className="tabs" aria-label="Pull requests">
        <a className="tab" href="#/" aria-current={tab === 'needs-you' ? 'page' : undefined}>
          <InboxIcon size={16} /> Needs you
          {needs && dashboard && <span className="counter">{needs.needs.length + waiting.slices.length}</span>}
        </a>
        <a className="tab" href="#/kaizen" aria-current={tab === 'kaizen' ? 'page' : undefined}>
          <IterationsIcon size={16} /> Opened in Kaizen
        </a>
        <a className="tab" href="#/created" aria-current={tab === 'created' ? 'page' : undefined}>
          <GitPullRequestIcon size={16} /> Created
          {dashboard && <span className="counter">{dashboard.created.total}</span>}
        </a>
        <a className="tab" href="#/review-requests" aria-current={tab === 'review-requests' ? 'page' : undefined}>
          <EyeIcon size={16} /> Review requests
          {dashboard && <span className="counter">{dashboard.reviewRequested.total}</span>}
        </a>
        {(tab === 'plans' || !!plans?.length) && (
          <a className="tab" href="#/plans" aria-current={tab === 'plans' ? 'page' : undefined}>
            <TasklistIcon size={16} /> Plans
          </a>
        )}
        <div className="tabs-actions">
          <div className="segmented" role="group" aria-label="Workspace">
            {(['work', 'personal'] as const).map((w) => (
              <button key={w} className="segmented-item" aria-pressed={workspace === w} onClick={() => changeWorkspace(w)}>
                {w === 'work' ? 'Work' : 'Personal'}
              </button>
            ))}
          </div>
        </div>
      </nav>

      {tab === 'plans' ? (
        <Plans plans={plans} />
      ) : tab === 'kaizen' ? (
        <PullRequestList {...list} workspace={workspace} />
      ) : tab === 'needs-you' ? (
        <>
          {error && <p className="flash flash-danger">Could not load what needs you: {error}</p>}
          {needs ? (
            <NeedsYou slices={waiting!.slices} {...needs} loading={!dashboard && !error} />
          ) : (
            !error && (
              <div className="box" aria-busy="true">
                <div className="box-row">
                  <div className="skeleton skeleton-row" />
                </div>
              </div>
            )
          )}
        </>
      ) : (
        <>
          {error && <p className="flash flash-danger">Could not ask GitHub for your pull requests: {error}</p>}
          {section ? (
            <Section section={section} tab={tab} />
          ) : (
            !error && (
              <div className="box" aria-busy="true">
                <div className="box-row">
                  <div className="skeleton skeleton-row" />
                </div>
              </div>
            )
          )}
        </>
      )}
    </section>
  )
}

/** Shows the GitHub PR at `url`; Open adds it to Kaizen, then replaces this route with its page. */
export function OpenPullRequest({ url }: { url: string }) {
  const ref = parsePullRequestUrl(url)
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState<string | null>(ref ? null : 'Expected a GitHub pull request URL')

  async function open() {
    setOpening(true)
    setError(null)
    try {
      const pr = await api.addPullRequest(url)
      location.replace(`#/prs/${pr.id}`)
    } catch (e) {
      setError((e as Error).message)
      setOpening(false)
    }
  }

  return (
    <>
      {error && (
        <p className="flash flash-danger">
          Could not open {url}: {error} <a href="#/">Back to pull requests</a>
        </p>
      )}
      {ref && (
        <div className="box">
          <div className="box-empty">
            <GitPullRequestIcon size={24} />
            <h2>
              {ref.owner}/{ref.repo}#{ref.number}
            </h2>
            <p className="muted">Kaizen fetches this pull request from GitHub and adds it to your pull requests.</p>
            <button className="btn btn-primary" onClick={open} disabled={opening}>
              {opening ? 'Opening…' : 'Open pull request'}
            </button>
          </div>
        </div>
      )}
    </>
  )
}
