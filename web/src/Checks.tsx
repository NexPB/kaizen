import type { CheckStep, Checks as ChecksState } from '@kaizen/server/types'
import { CheckCircleFillIcon, ChevronRightIcon, ContainerIcon, DotFillIcon, SkipIcon, StopIcon, XCircleFillIcon } from '@primer/octicons-react'
import { useEffect, useState } from 'react'
import { api } from './api.ts'
import { ApprovalRequest } from './Approval.tsx'
import { toast } from './toast.ts'

const ICONS = {
  waiting: <SkipIcon size={16} aria-label="Not run" />,
  running: <DotFillIcon size={16} aria-label="In progress" />,
  passed: <CheckCircleFillIcon size={16} aria-label="Passed" />,
  failed: <XCircleFillIcon size={16} aria-label="Failed" />,
}

/**
 * The checks agents.json names for the PR's repo, polled while they run; nothing for a repo without any.
 * `blocker` says why they cannot start. `onEnded` is called when checks this page saw running end.
 */
export function Checks({ prId, blocker, onEnded }: { prId: number; blocker: string | undefined; onEnded: (ok: boolean) => void }) {
  const [checks, setChecks] = useState<ChecksState | null>(null)
  const [busy, setBusy] = useState(false)
  const running = checks?.running ?? false

  useEffect(() => {
    let current = true
    api.getChecks(prId).then(
      (next) => current && setChecks(next),
      (e: Error) => current && toast(e.message),
    )
    return () => {
      current = false
    }
  }, [prId])

  useEffect(() => {
    if (!running) return
    let current = true
    let timer: ReturnType<typeof setTimeout>
    const poll = () =>
      api.getChecks(prId).then(
        (next) => {
          if (!current) return
          setChecks(next)
          if (next?.running) timer = setTimeout(poll, 2000)
          else onEnded(next !== null && passed(next))
        },
        () => {
          if (current) timer = setTimeout(poll, 2000)
        },
      )
    timer = setTimeout(poll, 2000)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [prId, running, onEnded])

  if (!checks) return null

  async function act(call: () => Promise<ChecksState | void>) {
    setBusy(true)
    try {
      const next = await call()
      if (next) setChecks(next)
    } catch (e) {
      toast((e as Error).message)
    }
    setBusy(false)
  }
  const start = () => act(() => api.startChecks(prId))

  const ran = checks.steps.some((s) => s.status !== 'waiting')
  const request = !running && checks.approval
  return (
    <section className="box pr-checks" aria-label="Checks">
      <div className="pr-checks-head">
        <ContainerIcon size={16} />
        <strong>Checks</strong>
        <span className="pr-checks-summary">{summary(checks)}</span>
        {running ? (
          <button className="btn btn-sm" disabled={busy} onClick={() => act(() => api.stopChecks(prId))}>
            <StopIcon size={16} />
            Stop
          </button>
        ) : (
          <button className="btn btn-sm" disabled={busy || !!blocker} title={blocker} onClick={start}>
            {ran || checks.error ? 'Run again' : 'Run checks'}
          </button>
        )}
      </div>
      {request && (
        <ApprovalRequest
          approval={request}
          reason={checks.error}
          onDecided={(a) => (a.status === 'approved' ? start() : setChecks({ ...checks, approval: a }))}
        />
      )}
      {!request && !running && checks.error && <p className="check-error pr-checks-error">{checks.error}</p>}
      {(ran || running) && (
        <details className="steps pr-checks-steps" key={String(passed(checks))} open={!passed(checks)}>
          <summary>
            <ChevronRightIcon size={16} className="steps-chevron" />
            {checks.steps.length} steps
          </summary>
          <ol className="checks">
            {checks.steps.map((step) => (
              <CheckStepRow key={step.name} step={step} />
            ))}
          </ol>
        </details>
      )}
    </section>
  )
}

/** A step's row, with its output when it failed. */
export function CheckStepRow({ step }: { step: CheckStep }) {
  return (
    <li className={`check check-${step.status === 'passed' ? 'succeeded' : step.status}`}>
      {ICONS[step.status]}
      <span>{step.name}</span>
      {step.seconds !== null && <span className="check-duration">{step.seconds}s</span>}
      {step.status === 'failed' && step.output && <pre className="test-check-output">{step.output}</pre>}
    </li>
  )
}

function passed(checks: ChecksState): boolean {
  return checks.steps.every((s) => s.status === 'passed')
}

function summary(checks: ChecksState): string {
  if (checks.running) {
    const step = checks.steps.find((s) => s.status === 'running')
    return step ? `Running ${step.name}…` : 'Preparing…'
  }
  if (checks.approval) return checks.approval.status === 'declined' ? 'Stopped: you declined it' : 'Stopped for your approval'
  if (checks.error) return 'Did not finish'
  const failed = checks.steps.find((s) => s.status === 'failed')
  if (failed) return `${failed.name} failed`
  return passed(checks) ? 'Passed on the latest commit' : 'Not run on the latest commit'
}
