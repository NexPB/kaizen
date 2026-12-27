import type { PlanDraftDetail, PlanDraftStatus, PlanRow } from '@kaizen/server/types'
import {
  AlertIcon,
  CheckCircleIcon,
  CircleIcon,
  EyeIcon,
  FileIcon,
  MilestoneIcon,
  TasklistIcon,
  TerminalIcon,
  TrashIcon,
  type Icon,
} from '@primer/octicons-react'
import { useCallback, useEffect, useState } from 'react'
import { api } from './api.ts'
import type { Crumb } from './App.tsx'
import { Markdown } from './Markdown.tsx'
import { toast } from './toast.ts'
import { useTerminalProblem } from './useTerminalProblem.ts'

export const DRAFT_STATUS: Record<PlanDraftStatus, { label: string; Icon: Icon; className: string }> = {
  terminal: { label: 'With you in a terminal', Icon: TerminalIcon, className: 'icon-attention' },
  review: { label: 'Waiting for your review', Icon: EyeIcon, className: 'icon-attention' },
  created: { label: 'Created', Icon: CheckCircleIcon, className: 'icon-success' },
  discarded: { label: 'Discarded', Icon: TrashIcon, className: 'icon-muted' },
}

/** A plan before it leaves the machine: the files it pushes, the slices Kaizen reads from it, and what creating it does. */
export function PlanDraftView({ id, onCrumbs }: { id: number; onCrumbs: (crumbs: Crumb[]) => void }) {
  const [draft, setDraft] = useState<PlanDraftDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<'terminal' | 'handback' | 'create' | 'discard' | null>(null)
  const [discarding, setDiscarding] = useState(false)
  const terminalProblem = useTerminalProblem()

  const load = useCallback(
    () =>
      api.getPlanDraft(id).then(
        (next) => {
          setDraft(next)
          setError(null)
        },
        (e: Error) => setError(e.message),
      ),
    [id],
  )
  useEffect(() => {
    void load()
    addEventListener('focus', load)
    return () => removeEventListener('focus', load)
  }, [load])

  const { repo, branch } = draft ?? {}
  useEffect(() => {
    if (!branch) return
    onCrumbs([{ label: `${repo} plan draft` }])
    document.title = `${branch} · Plan draft · Kaizen`
  }, [repo, branch, onCrumbs])

  if (error && !draft) {
    return (
      <p className="flash flash-danger">
        <AlertIcon size={16} />
        <span className="flash-message">{error} <a href="#/plans">Back to plans</a></span>
      </p>
    )
  }
  if (!draft) return <div className="skeleton skeleton-file" aria-busy="true" aria-label="Loading the plan" />

  async function act(kind: NonNullable<typeof busy>, call: () => Promise<unknown>) {
    setBusy(kind)
    try {
      await call()
    } catch (e) {
      toast((e as Error).message)
      await load()
    }
    setBusy(null)
  }

  const inTerminal = () => act('terminal', () => api.continuePlanDraft(id).then(load))
  const handBack = () => act('handback', () => api.handBackPlanDraft(id).then(load))
  const create = (sha: string) =>
    act('create', async () => {
      await api.createPlan(id, sha)
      location.hash = '#/plans'
    })
  const discard = () =>
    act('discard', async () => {
      await api.discardPlanDraft(id)
      location.hash = '#/plans'
    })

  const { label, Icon: StatusIcon, className } = DRAFT_STATUS[draft.status]
  const { sha, entry } = draft
  return (
    <section>
      <header className="pr-header">
        <h1 className="pr-title">New plan</h1>
        <div className="pr-meta">
          <span className="slice-status">
            <StatusIcon size={16} className={className} />
            <strong>{label}</strong>
          </span>
          <span>
            <span className="ref">{draft.branch}</span> from <span className="ref">{draft.baseRef}</span> in {draft.owner}/{draft.repo}
          </span>
          {draft.status === 'created' && <a href="#/plans">Show the plan</a>}
        </div>
      </header>

      <article className="comment slice-summary">
        <header className="comment-header">
          <div className="comment-meta"><strong>Your goal</strong></div>
        </header>
        <div className="comment-body markdown"><Markdown>{draft.goal}</Markdown></div>
      </article>

      {draft.status === 'terminal' && (
        <p className="muted plan-draft-hint">
          The plan is open in a Rex tab. When you and the agent agree and it has committed the plan, hand it back to review it here.
        </p>
      )}
      {draft.status === 'review' && draft.problems.length > 0 && (
        <div className="flash flash-attention">
          <AlertIcon size={16} />
          <span className="flash-message">The plan is not ready. Continue in the terminal and ask the agent to fix this:</span>
          <ul className="flash-list">{draft.problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
        </div>
      )}

      {draft.status === 'review' && (
        <>
          {draft.rows.length > 0 && (
            <div className="box plan-draft-box">
              <h2 className="box-header needs-header">
                <TasklistIcon size={16} />
                Slices
              </h2>
              {draft.rows.map((row, i) => <Row key={i} row={row} />)}
            </div>
          )}
          {draft.files.map(({ path, text }) => (
            <div key={path} className="box plan-draft-box">
              <h2 className="box-header needs-header">
                <FileIcon size={16} />
                {path}
              </h2>
              {path.endsWith('/SKILL.md') ? (
                <pre className="plan-draft-source">{text}</pre>
              ) : (
                <div className="plan-draft-text markdown"><Markdown>{text}</Markdown></div>
              )}
            </div>
          ))}
        </>
      )}
      {draft.status === 'review' && entry && draft.problems.length === 0 && (
        <div className="box plan-draft-box">
          <h2 className="box-header needs-header">Create plan adds this to agents.json for {draft.owner}/{draft.repo}</h2>
          <pre className="plan-draft-source">{JSON.stringify({ plan: entry }, null, 2)}</pre>
        </div>
      )}

      {(draft.status === 'terminal' || draft.status === 'review') && (
        <div className="slice-reply slice-actions">
          {discarding ? (
            <>
              <span>Discard the plan and its commits?</span>
              <button className="btn" disabled={busy !== null} onClick={() => setDiscarding(false)}>Cancel</button>
              <button className="btn btn-danger" disabled={busy !== null} onClick={discard} autoFocus>
                {busy === 'discard' ? 'Discarding…' : 'Discard plan'}
              </button>
            </>
          ) : (
            <button className="btn btn-danger" disabled={busy !== null} onClick={() => setDiscarding(true)}>Discard</button>
          )}
          <span className="slice-actions-end">
            <button className="btn" disabled={busy !== null || terminalProblem !== null} title={terminalProblem ?? "Open the agent's session in a Rex tab"} onClick={inTerminal}>
              <TerminalIcon size={16} />
              {busy === 'terminal' ? 'Opening…' : draft.status === 'terminal' ? 'Show terminal' : 'Continue in terminal'}
            </button>
            {draft.status === 'terminal' ? (
              <button className="btn btn-primary" disabled={busy !== null} onClick={handBack}>
                {busy === 'handback' ? 'Handing back…' : 'Hand back'}
              </button>
            ) : (
              <button
                className="btn btn-primary"
                disabled={busy !== null || !sha || draft.problems.length > 0}
                title={draft.problems.length > 0 ? 'Fix the problems above first' : `Push ${draft.branch} and add the plan to agents.json`}
                onClick={() => sha && create(sha)}
              >
                {busy === 'create' ? 'Creating…' : 'Create plan'}
              </button>
            )}
          </span>
        </div>
      )}
    </section>
  )
}

function Row({ row }: { row: PlanRow }) {
  const gate = row.number === null
  return (
    <div className="box-row pr-row plan-row">
      <span className="pr-row-icon">
        {gate ? (
          <MilestoneIcon size={16} className="icon-muted" aria-label="Gate" />
        ) : (
          <CircleIcon size={16} className="icon-muted" aria-label="Slice" />
        )}
      </span>
      <div className="pr-row-main">
        <span className={gate ? 'muted' : 'plan-name'}>{gate ? row.name : `${row.number}. ${row.name}`}</span>
      </div>
    </div>
  )
}
