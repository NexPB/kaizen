import { GitPullRequestIcon, TasklistIcon } from '@primer/octicons-react'
import { useEffect, useState } from 'react'
import { Home, OpenPullRequest, type HomeTab } from './Home.tsx'
import { PlanDraftView } from './PlanDraftView.tsx'
import { Plans } from './Plans.tsx'
import { PullRequestView, type Tab } from './PullRequestView.tsx'
import { SliceView } from './SliceView.tsx'
import { Toaster } from './Toaster.tsx'

function useHashRoute(): string {
  const [hash, setHash] = useState(location.hash)
  useEffect(() => {
    const onChange = () => setHash(location.hash)
    addEventListener('hashchange', onChange)
    return () => removeEventListener('hashchange', onChange)
  }, [])
  return hash
}

function KaizenMark() {
  return (
    <svg viewBox="0 0 96 96" width="32" height="32" fill="currentColor" aria-hidden="true">
      <path d="M32 93.25A48 48 0 1 1 64 93.25C61 90 58 86 58.5 83C59 81 62 80 64.32 77.73C69.76 75.49 73.28 71.01 73.47 65.89C73.6 62.69 72.45 60.13 71.68 56.29C71.04 51.17 71.17 46.05 72.19 42.21C74.37 39.65 76.16 35.81 75.52 30.05C75.01 24.93 76.48 17.89 73.6 12.9C72.96 11.62 71.17 11.49 70.08 12.64C67.2 15.97 62.72 24.29 57.92 31.01C54.72 33.57 51.2 35.3 48 35.3C44.8 35.3 41.28 33.57 38.08 31.01C33.28 24.29 28.8 15.97 25.92 12.64C24.83 11.49 23.04 11.62 22.4 12.9C19.52 17.89 20.99 24.93 20.48 30.05C19.84 35.81 21.63 39.65 23.81 42.21C24.83 46.05 24.96 51.17 24.32 56.29C23.55 60.13 22.4 62.69 22.53 65.89C22.72 71.01 26.24 75.49 31.68 77.73C34 80 37 81 37.5 83C38 86 35 90 32 93.25Z"/>
      <path fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" d="M57.92 31.01C63.36 30.37 69.12 34.53 72.19 42.21 M38.08 31.01C32.64 30.37 26.88 34.53 23.81 42.21 M35.2 65.89C36.48 57.57 42.24 52.19 48 52.19C53.76 52.19 59.52 57.57 60.8 65.89 M48 62.05L48 72.29C50.56 75.49 53.76 78.37 56.96 79.65 M48 62.05L48 72.29C45.44 75.49 42.24 78.37 39.04 79.65"/>
      <path d="M48 56.42C50.88 56.42 52.99 59.17 52.86 60.45L48 62.82L43.14 60.45C43.01 59.17 45.12 56.42 48 56.42Z"/>
      <circle cx="62.21" cy="53.28" r="3.6"/>
      <circle cx="33.79" cy="53.28" r="3.6"/>
    </svg>
  )
}

export type Crumb = { label: string; href?: string }

export default function App() {
  const [path, query] = useHashRoute().split('?')
  const route = path.match(/^#\/prs\/(\d+)(\/files(?:\/(\d+))?|\/commits\/([0-9a-f]{40})|\/reviews|\/discussion)?$/)
  const sliceRoute = path.match(/^#\/slices\/(\d+)(\/terminal)?$/)
  const sliceId = sliceRoute ? Number(sliceRoute[1]) : null
  const draftId = Number(path.match(/^#\/plans\/drafts\/(\d+)$/)?.[1]) || null
  const inPlans = path === '#/plans' || sliceId !== null || draftId !== null
  const [crumbs, setCrumbs] = useState<Crumb[]>([])
  const [headerEnd, setHeaderEnd] = useState<HTMLElement | null>(null)
  const prId = route ? Number(route[1]) : null
  const tab: Tab =
    route?.[2] === '/reviews' ? 'reviews' : route?.[2] === '/discussion' ? 'discussion' : route?.[2] ? 'files' : 'rounds'
  const roundRunId = route?.[3] ? Number(route[3]) : null
  const commitSha = route?.[4] ?? null
  const params = new URLSearchParams(query)
  const focusComment = Number(params.get('comment')) || null
  const focusThread = params.get('thread')
  const focusRound = Number(params.get('round')) || null
  const homeTabs: Record<string, HomeTab> = { '#/created': 'created', '#/review-requests': 'review-requests', '#/kaizen': 'kaizen' }
  const homeTab = homeTabs[path] ?? 'needs-you'

  useEffect(() => {
    if (prId === null && sliceId === null && draftId === null) {
      setCrumbs([])
      document.title = inPlans ? 'Plans · Kaizen' : 'Pull requests · Kaizen'
    }
  }, [prId, sliceId, draftId, inPlans])

  return (
    <>
      <header className="app-header">
        <a href="#/" className="app-mark" aria-label="Kaizen home">
          <KaizenMark />
        </a>
        <nav className="app-nav" aria-label="Kaizen">
          <a className="app-nav-item" href="#/" aria-label="Pull requests" aria-current={inPlans ? undefined : 'true'}>
            <GitPullRequestIcon size={16} />
            <span>Pull requests</span>
          </a>
          <a className="app-nav-item" href="#/plans" aria-label="Plans" aria-current={inPlans ? 'true' : undefined}>
            <TasklistIcon size={16} />
            <span>Plans</span>
          </a>
        </nav>
        {crumbs.length > 0 && (
          <nav className="crumbs" aria-label="Breadcrumb">
            {crumbs.map((c, i) => [
              i > 0 && <span key={`${c.label}/`} className="sep" aria-hidden="true">/</span>,
              c.href ? (
                <a key={c.label} className="crumb" href={c.href}>{c.label}</a>
              ) : (
                <span key={c.label} className="crumb">{c.label}</span>
              ),
            ])}
          </nav>
        )}
        <div className="app-header-end" ref={setHeaderEnd} />
      </header>
      <main>
        {prId !== null ? (
          <PullRequestView id={prId} tab={tab} roundRunId={roundRunId} commitSha={commitSha} focusComment={focusComment} focusThread={focusThread} focusRound={focusRound} onCrumbs={setCrumbs} />
        ) : sliceId !== null ? (
          <SliceView key={sliceId} id={sliceId} terminalOpen={sliceRoute?.[2] !== undefined} headerEnd={headerEnd} onCrumbs={setCrumbs} />
        ) : draftId !== null ? (
          <PlanDraftView key={draftId} id={draftId} onCrumbs={setCrumbs} />
        ) : path === '#/plans' ? (
          <Plans />
        ) : path === '#/open' && params.get('url') ? (
          <OpenPullRequest key={params.get('url')} url={params.get('url')!} />
        ) : (
          <Home
            tab={homeTab}
            list={{ archived: params.has('archived'), page: Math.max(1, Number(params.get('page')) || 1), search: params.get('q') ?? '' }}
          />
        )}
      </main>
      <Toaster />
    </>
  )
}
