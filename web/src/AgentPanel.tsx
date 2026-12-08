import type { AgentRun, AgentRunDetail, PullRequest, Repo } from '@kaizen/server/types'
import { useEffect, useState, type FormEvent } from 'react'
import { api } from './api.ts'

type Props = {
  pr: PullRequest
  repo: Repo | null
  runs: AgentRun[]
  unsent: number
  onRepoSaved: (repo: Repo) => void
  onRunsChanged: () => void
}

export function AgentPanel({ pr, repo, runs, unsent, onRepoSaved, onRunsChanged }: Props) {
  const [error, setError] = useState<string | null>(null)
  const latest = runs[0]
  const running = latest?.status === 'running'

  async function send() {
    setError(null)
    try {
      await api.startRun(pr.id)
      onRunsChanged()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  return (
    <section className="agent-panel">
      {repo ? (
        <div className="agent-bar">
          <span className="muted mono" title="Local clone">{repo.clonePath}</span>
          <button disabled={running || unsent === 0} onClick={send}>
            {running
              ? 'Agent running…'
              : unsent === 0
                ? 'No unsent comments'
                : `Send ${unsent} ${unsent === 1 ? 'comment' : 'comments'} to agent`}
          </button>
        </div>
      ) : (
        <RepoForm pr={pr} onSaved={onRepoSaved} />
      )}
      {error && <p className="error">{error}</p>}
      {latest && <RunView key={latest.id} run={latest} onFinished={onRunsChanged} />}
    </section>
  )
}

function RepoForm({ pr, onSaved }: { pr: PullRequest; onSaved: (repo: Repo) => void }) {
  const [clonePath, setClonePath] = useState('')
  const [error, setError] = useState<string | null>(null)

  async function save(event: FormEvent) {
    event.preventDefault()
    setError(null)
    try {
      onSaved(await api.saveRepo(pr.owner, pr.repo, clonePath))
    } catch (e) {
      setError((e as Error).message)
    }
  }

  return (
    <form className="agent-bar" onSubmit={save}>
      <input
        value={clonePath}
        onChange={(e) => setClonePath(e.target.value)}
        placeholder={`Local clone of ${pr.owner}/${pr.repo}, e.g. ~/code/${pr.repo}`}
        aria-label="Local clone path"
      />
      <button disabled={!clonePath}>Save clone</button>
      {error && <p className="error">{error}</p>}
    </form>
  )
}

function RunView({ run, onFinished }: { run: AgentRun; onFinished: () => void }) {
  const [detail, setDetail] = useState<AgentRunDetail | null>(null)

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      const next = await api.getRun(run.id)
      if (cancelled) return
      setDetail(next)
      if (next.status === 'running') timer = setTimeout(poll, 1500)
      else if (run.status === 'running') onFinished()
    }
    poll()
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [run.id, run.status, onFinished])

  const shown = detail ?? { ...run, events: [] }
  return (
    <div className={`run run-${shown.status}`}>
      <header>
        <strong>Run #{shown.id}</strong>
        <span className="badge">{shown.status}</span>
        {shown.startSha && shown.endSha && shown.startSha !== shown.endSha && (
          <span className="muted mono">
            {shown.startSha.slice(0, 7)}..{shown.endSha.slice(0, 7)} (local, not pushed)
          </span>
        )}
      </header>
      {shown.error && <p className="error">{shown.error}</p>}
      <ol className="events">
        {shown.events
          .filter((e) => e.kind === 'tool' || e.text !== shown.result)
          .map((e) => (
            <li key={e.seq} className={`event event-${e.kind}`}>{e.text}</li>
          ))}
      </ol>
      {shown.result && <p className="result">{shown.result}</p>}
    </div>
  )
}
