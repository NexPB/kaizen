import type { Plan, PlanDraft, PlanItem, Workspace } from '@kaizen/server/types'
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
import { NewPlan } from './NewPlan.tsx'
import { askToNotify } from './notify.ts'
import { DRAFT_STATUS } from './PlanDraftView.tsx'
import { toast } from './toast.ts'
import { useTerminalProblem } from './useTerminalProblem.ts'
import { getWorkspace, setWorkspace as saveWorkspace } from './workspace.ts'
import { WorkspaceSwitch } from './WorkspaceSwitch.tsx'

/** The plans of the workspace last picked, as the clones last fetched them, then as GitHub has them. */
export function Plans() {
  const [workspace, setWorkspace] = useState(getWorkspace)
  const [fetched, setFetched] = useState<{ workspace: Workspace; list: Plan[] } | null>(null)
  const [drafts, setDrafts] = useState<{ workspace: Workspace; list: PlanDraft[] } | null>(null)
  const [adding, setAdding] = useState(false)
  const terminalProblem = useTerminalProblem()

  useEffect(() => {
    let current = true
    const show = (list: Plan[]) => current && setFetched({ workspace, list })
    api.listPlanDrafts(workspace).then(
      (list) => current && setDrafts({ workspace, list }),
      (e: Error) => current && toast(e.message),
    )
    api.listPlans(workspace, false).then(
      (list) => {
        show(list)
        if (current && list.length > 0) api.listPlans(workspace, true).then(show, () => {})
      },
      (e: Error) => current && toast(e.message),
    )
    return () => {
      current = false
    }
  }, [workspace])

  function changeWorkspace(next: Workspace) {
    saveWorkspace(next)
    setWorkspace(next)
  }

  const plans = fetched?.workspace === workspace ? fetched.list : null
  const open = drafts?.workspace === workspace ? drafts.list : null
  return (
    <section>
      <header className="plans-head">
        <h1>Plans</h1>
        <div className="plans-head-end">
          <WorkspaceSwitch workspace={workspace} onChange={changeWorkspace} />
          <button className="btn" disabled={adding || terminalProblem !== null} title={terminalProblem ?? undefined} onClick={() => setAdding(true)}>New plan</button>
        </div>
      </header>
      {adding && <NewPlan key={workspace} workspace={workspace} onCancel={() => setAdding(false)} />}
      {open && open.length > 0 && <Drafts drafts={open} />}
      {!plans && <div className="skeleton skeleton-row" aria-busy="true" aria-label="Loading plans" />}
      {plans?.length === 0 && open?.length === 0 && !adding && (
        <div className="box">
          <div className="box-empty">
            <TasklistIcon size={24} />
            <h2>No plans</h2>
            <p className="muted">Write one with an agent, and agents can then work through its slices one pull request at a time.</p>
          </div>
        </div>
      )}
      {plans?.map((plan) => <PlanBox key={`${plan.owner}/${plan.repo}`} plan={plan} />)}
    </section>
  )
}

function Drafts({ drafts }: { drafts: PlanDraft[] }) {
  return (
    <div className="box needs-box">
      <h2 className="box-header needs-header">
        <TasklistIcon size={16} />
        Being written
      </h2>
      {drafts.map((draft) => {
        const { label, Icon, className } = DRAFT_STATUS[draft.status]
        return (
          <div key={draft.id} className="box-row pr-row plan-row">
            <span className="pr-row-icon"><Icon size={16} className={className} aria-label={label} /></span>
            <div className="pr-row-main">
              <a href={`#/plans/drafts/${draft.id}`} className="pr-row-title plan-name plan-active">{draft.branch}</a>
              <span className="muted plan-draft-repo">{draft.owner}/{draft.repo}</span>
            </div>
          </div>
        )
      })}
    </div>
  )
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
