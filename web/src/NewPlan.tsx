import type { Repo, Workspace } from '@kaizen/server/types'
import { AlertIcon } from '@primer/octicons-react'
import { useEffect, useState, type FormEvent } from 'react'
import { api } from './api.ts'
import { toast } from './toast.ts'

/** Asks what a new plan is for, then opens an agent in a terminal to write it with the reviewer. */
export function NewPlan({ workspace, onCancel }: { workspace: Workspace; onCancel: () => void }) {
  const [repos, setRepos] = useState<Repo[] | null>(null)
  const [picked, setPicked] = useState('')
  const [branch, setBranch] = useState('')
  const [goal, setGoal] = useState('')
  const [starting, setStarting] = useState(false)

  useEffect(() => {
    let current = true
    api.listRepos(workspace).then(
      (list) => current && setRepos(list),
      (e: Error) => current && toast(e.message),
    )
    return () => {
      current = false
    }
  }, [workspace])

  const repo = repos?.find((r) => `${r.owner}/${r.repo}` === picked) ?? repos?.[0]
  const ready = repo && branch.trim() && goal.trim()

  async function start(e: FormEvent) {
    e.preventDefault()
    if (!repo || !ready || starting) return
    setStarting(true)
    try {
      const draft = await api.startPlanDraft(repo.owner, repo.repo, branch.trim(), goal.trim())
      location.hash = `#/plans/drafts/${draft.id}`
    } catch (e) {
      toast((e as Error).message)
      setStarting(false)
    }
  }

  if (repos?.length === 0) {
    return (
      <div className="flash flash-attention">
        <AlertIcon size={16} />
        <span className="flash-message">
          No repository here has a local clone. Open one of its pull requests and set the clone first.
        </span>
        <button className="btn" onClick={onCancel}>Close</button>
      </div>
    )
  }
  return (
    <form className="box new-plan" onSubmit={start}>
      <h2 className="box-header needs-header">New plan</h2>
      <div className="new-plan-fields">
        <div className="new-plan-where">
          <label>
            Repository
            <select className="form-control" value={repo ? `${repo.owner}/${repo.repo}` : ''} disabled={!repos} onChange={(e) => setPicked(e.target.value)}>
              {repos?.map((r) => <option key={`${r.owner}/${r.repo}`}>{`${r.owner}/${r.repo}`}</option>)}
            </select>
          </label>
          <label>
            Branch
            <input
              className="form-control"
              placeholder="me/checkout-rewrite"
              autoCapitalize="off"
              autoComplete="off"
              spellCheck={false}
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
              autoFocus
            />
          </label>
        </div>
        <p className="muted">Every slice's pull request merges into this new branch. Its last part names the plan.</p>
        <label>
          Goal
          <textarea
            className="form-control"
            placeholder="What should change, and why?"
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void start(e)
            }}
          />
        </label>
        <div className="slice-actions">
          <span className="muted">An agent reads the code, then writes the plan with you in a Rex tab.</span>
          <span className="slice-actions-end">
            <button type="button" className="btn" disabled={starting} onClick={onCancel}>Cancel</button>
            <button
              className="btn btn-primary"
              disabled={!ready || starting}
              title={ready ? undefined : 'Name a branch and a goal first'}
            >
              {starting ? 'Opening terminal…' : 'Start planning'}
            </button>
          </span>
        </div>
      </div>
    </form>
  )
}
