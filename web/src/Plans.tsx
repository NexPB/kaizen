import type { Plan, PlanItem, Workspace } from '@kaizen/server/types'
import {
  AlertIcon,
  CheckCircleFillIcon,
  CircleIcon,
  DotFillIcon,
  GitPullRequestIcon,
  LinkExternalIcon,
  MilestoneIcon,
  TasklistIcon,
} from '@primer/octicons-react'
import { useEffect, useState } from 'react'
import { api } from './api.ts'
import { askToNotify } from './notify.ts'
import { toast } from './toast.ts'

/** The plans of `workspace` as the clones last fetched them, then, with `refresh`, as GitHub has them; null until the first answer. */
export function usePlans(workspace: Workspace, refresh: boolean): Plan[] | null {
  const [plans, setPlans] = useState<{ workspace: Workspace; list: Plan[] } | null>(null)

  useEffect(() => {
    let current = true
    const show = (list: Plan[]) => current && setPlans({ workspace, list })
    api.listPlans(workspace, false).then(
      (list) => {
        show(list)
        if (current && refresh && list.length > 0) api.listPlans(workspace, true).then(show, () => {})
      },
      (e: Error) => current && toast(e.message),
    )
    return () => {
      current = false
    }
  }, [workspace, refresh])

  return plans?.workspace === workspace ? plans.list : null
}

export function Plans({ plans }: { plans: Plan[] | null }) {
  if (!plans) return <div className="skeleton skeleton-row" aria-busy="true" />
  if (plans.length === 0) {
    return (
      <div className="box">
        <div className="box-empty">
          <TasklistIcon size={24} />
          <h2>No plans</h2>
          <p className="muted">Name a repository's plan in agents.json, and an agent can work through its slices.</p>
        </div>
      </div>
    )
  }
  return plans.map((plan) => <PlanBox key={`${plan.owner}/${plan.repo}`} plan={plan} />)
}

function PlanBox({ plan }: { plan: Plan }) {
  const [starting, setStarting] = useState(false)

  async function start(number: number) {
    setStarting(true)
    askToNotify()
    try {
      const slice = await api.startSlice(plan.owner, plan.repo, number)
      location.hash = `#/slices/${slice.id}`
    } catch (e) {
      toast((e as Error).message)
      setStarting(false)
    }
  }

  return (
    <div className="box needs-box">
      <h2 className="box-header needs-header">
        <TasklistIcon size={16} />
        {plan.owner}/{plan.repo}
        {plan.branch && <span className="ref">{plan.branch}</span>}
        <a className="box-header-link" href={plan.url} target="_blank" rel="noreferrer">
          View plan <LinkExternalIcon size={16} />
        </a>
      </h2>
      {plan.error && <PlanNote>{plan.error}</PlanNote>}
      {plan.next !== null && !!plan.behind && (
        <PlanNote>
          {plan.branch} lacks {plan.behind} {plan.behind === 1 ? 'commit' : 'commits'} of the default branch. Merge them first to
          start the slice on current code.
        </PlanNote>
      )}
      {plan.items.map((item) => (
        <div key={`${item.number}:${item.name}`} className="box-row pr-row plan-row">
          <span className="pr-row-icon">
            <ItemIcon item={item} />
          </span>
          <div className="pr-row-main">
            <ItemName item={item} />
            {item.number === plan.next && item.number !== null && (
              <button className="btn btn-sm btn-primary" disabled={starting} onClick={() => start(item.number!)}>
                {starting ? 'Starting…' : 'Start slice'}
              </button>
            )}
          </div>
        </div>
      ))}
      {plan.blocker && !plan.items.some((i) => i.state === 'active') && <div className="box-row muted">{plan.blocker}.</div>}
    </div>
  )
}

function PlanNote({ children }: { children: React.ReactNode }) {
  return (
    <div className="box-row plan-note">
      <AlertIcon size={16} />
      <span>{children}</span>
    </div>
  )
}

function ItemName({ item }: { item: PlanItem }) {
  if (item.number === null) return <span className="muted">{item.name}</span>
  const label = `${item.number}. ${item.name}`
  if (item.state === 'active') return <a href={`#/slices/${item.sliceId}`} className="pr-row-title plan-name plan-active">{label}</a>
  if (item.prUrl) return <a href={`#/open?url=${encodeURIComponent(item.prUrl)}`} className="pr-row-title plan-name">{label}</a>
  if (item.sliceId !== null && item.state !== 'todo') {
    return <a href={`#/slices/${item.sliceId}`} className="pr-row-title plan-name">{label}</a>
  }
  return <span className="plan-name">{label}</span>
}

function ItemIcon({ item }: { item: PlanItem }) {
  if (item.state === 'done') return <CheckCircleFillIcon size={16} className="icon-success" aria-label="Done" />
  if (item.state === 'review') return <GitPullRequestIcon size={16} className="icon-success" aria-label="In review" />
  if (item.state === 'active') return <DotFillIcon size={16} className="icon-attention" aria-label="In progress" />
  if (item.number === null) return <MilestoneIcon size={16} className="icon-muted" aria-label="Gate" />
  return <CircleIcon size={16} className="icon-muted" aria-label="To do" />
}
