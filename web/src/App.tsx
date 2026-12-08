import { useEffect, useState } from 'react'
import { PullRequestList } from './PullRequestList.tsx'
import { PullRequestView } from './PullRequestView.tsx'

function useHashRoute(): string {
  const [hash, setHash] = useState(location.hash)
  useEffect(() => {
    const onChange = () => setHash(location.hash)
    addEventListener('hashchange', onChange)
    return () => removeEventListener('hashchange', onChange)
  }, [])
  return hash
}

export default function App() {
  const prId = useHashRoute().match(/^#\/prs\/(\d+)$/)?.[1]

  return (
    <>
      <header className="topbar">
        <a href="#/" className="brand">kaizen</a>
      </header>
      <main>
        {prId ? <PullRequestView id={Number(prId)} /> : <PullRequestList />}
      </main>
    </>
  )
}
