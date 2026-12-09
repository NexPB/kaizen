import { IterationsIcon } from '@primer/octicons-react'
import { useEffect, useState } from 'react'
import { PullRequestList } from './PullRequestList.tsx'
import { PullRequestView, type Tab } from './PullRequestView.tsx'

function useHashRoute(): string {
  const [hash, setHash] = useState(location.hash)
  useEffect(() => {
    const onChange = () => setHash(location.hash)
    addEventListener('hashchange', onChange)
    return () => removeEventListener('hashchange', onChange)
  }, [])
  return hash
}

export type Crumb = { label: string; href?: string }

export default function App() {
  const [path, query] = useHashRoute().split('?')
  const route = path.match(/^#\/prs\/(\d+)(\/files(?:\/(\d+))?)?$/)
  const [crumbs, setCrumbs] = useState<Crumb[]>([])
  const prId = route ? Number(route[1]) : null
  const tab: Tab = route?.[2] ? 'files' : 'rounds'
  const roundRunId = route?.[3] ? Number(route[3]) : null
  const focusComment = Number(new URLSearchParams(query).get('comment')) || null

  useEffect(() => {
    if (prId === null) {
      setCrumbs([])
      document.title = 'Pull requests · Kaizen'
    }
  }, [prId])

  return (
    <>
      <header className="app-header">
        <a href="#/" className="app-mark" aria-label="Kaizen home">
          <IterationsIcon size={16} />
        </a>
        <nav className="crumbs" aria-label="Breadcrumb">
          <a className="crumb" href="#/">Pull requests</a>
          {crumbs.map((c) => [
            <span key={`${c.label}/`} className="sep" aria-hidden="true">/</span>,
            c.href ? (
              <a key={c.label} className="crumb" href={c.href}>{c.label}</a>
            ) : (
              <span key={c.label} className="crumb">{c.label}</span>
            ),
          ])}
        </nav>
      </header>
      <main>
        {prId === null ? <PullRequestList /> : <PullRequestView id={prId} tab={tab} roundRunId={roundRunId} focusComment={focusComment} onCrumbs={setCrumbs} />}
      </main>
    </>
  )
}
