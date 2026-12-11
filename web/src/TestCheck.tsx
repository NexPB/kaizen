import type { HunkCheck, Side, TestCheck } from '@kaizen/server/types'
import type { Hunk } from '@pierre/diffs'
import { AlertIcon, BeakerIcon, CheckCircleIcon, PackageIcon, StopIcon, XCircleIcon } from '@primer/octicons-react'
import { useEffect, useState, type FormEvent } from 'react'
import { api } from './api.ts'
import { toast } from './toast.ts'

/**
 * The PR's test check, polled while it runs. `onEnded` is called when a check this page saw running ends.
 * `null` until `initial` is.
 */
export function useTestCheck(prId: number, initial: TestCheck | null, onEnded: (ok: boolean) => void) {
  const [check, setCheck] = useState<TestCheck | null>(initial)
  const [seen, setSeen] = useState(initial)
  if (initial !== seen) {
    setSeen(initial)
    setCheck(initial)
  }
  const running = check?.running ?? false
  useEffect(() => {
    if (!running) return
    let current = true
    let timer: ReturnType<typeof setTimeout>
    const poll = () =>
      api.getTestCheck(prId).then((next) => {
        if (!current) return
        setCheck(next)
        if (next.running) timer = setTimeout(poll, 2000)
        else onEnded(next.error === null)
      })
    timer = setTimeout(poll, 2000)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [prId, running, onEnded])

  const act = (call: Promise<TestCheck>) => call.then(setCheck, (e: Error) => toast(e.message))
  return {
    check,
    start: () => act(api.startTestCheck(prId)),
    stop: () => act(api.stopTestCheck(prId)),
    reload: () => act(api.getTestCheck(prId)),
  }
}

export type TestCheckProps = {
  check: TestCheck
  onStart: () => void
  onStop: () => void
  onCommand: (command: string | null) => Promise<void>
}

/** The toolbar's view of the test check: its command, its progress or its tally, and the button that runs it. */
export function TestCheckControl({ check, onStart, onStop, onCommand }: TestCheckProps) {
  const [editing, setEditing] = useState(false)
  const count = (outcome: HunkCheck['outcome']) => check.hunks.filter((h) => h.outcome === outcome).length

  if (editing || check.command === null) {
    return <CommandForm command={check.command} onSave={(c) => onCommand(c).then(() => setEditing(false))} onCancel={check.command === null ? undefined : () => setEditing(false)} />
  }
  return (
    <div className="test-check">
      <BeakerIcon size={16} />
      <button className="test-check-command" title="Change the test command" onClick={() => setEditing(true)} disabled={check.running}>
        <code>{check.command}</code>
      </button>
      {check.running ? (
        <>
          <span>
            {check.total === 0 && check.done === 0
              ? 'Preparing…'
              : `Checking hunk ${Math.min(check.done + 1, check.total)} of ${check.total}…`}
          </span>
          <button className="btn btn-sm" onClick={onStop}>
            <StopIcon size={16} />
            Stop
          </button>
        </>
      ) : (
        <>
          {check.error ? (
            <span className="test-check-error" title={check.error}>{check.error.split('\n')[0]}</span>
          ) : (
            check.hunks.length > 0 && (
              <span>
                {count('caught')} caught · {count('missed')} untested
                {count('needed') > 0 && ` · ${count('needed')} needed to compile`}
                {count('broke') > 0 && ` · ${count('broke')} broke the run`}
              </span>
            )
          )}
          <button
            className="btn btn-sm"
            onClick={onStart}
            title="Undo each hunk in turn and run the tests, to see which tests notice"
          >
            {check.hunks.length > 0 || check.error ? 'Check again' : 'Check tests'}
          </button>
        </>
      )}
    </div>
  )
}

function CommandForm(props: { command: string | null; onSave: (command: string | null) => Promise<void>; onCancel?: () => void }) {
  const { command, onSave, onCancel } = props
  const [value, setValue] = useState(command ?? '')

  function save(event: FormEvent) {
    event.preventDefault()
    onSave(value.trim() || null).catch((e: Error) => toast(e.message))
  }

  return (
    <form className="test-check" onSubmit={save}>
      <BeakerIcon size={16} />
      <input
        className="form-control"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => e.key === 'Escape' && onCancel?.()}
        placeholder="Test command, such as mix test"
        aria-label="Command that runs the repo's tests from its root"
        autoFocus={command !== null}
      />
      <button className="btn btn-sm">Save</button>
      {onCancel && (
        <button type="button" className="btn btn-sm btn-invisible" onClick={onCancel}>
          Cancel
        </button>
      )}
    </form>
  )
}

/** The line a hunk's check is shown under: the hunk's last changed line. */
export function hunkAnchor(hunk: Hunk): { side: Side; line: number } {
  let oldLine = hunk.deletionStart
  let newLine = hunk.additionStart
  let anchor = { side: 'new' as Side, line: newLine }
  for (const block of hunk.hunkContent) {
    if (block.type === 'context') {
      oldLine += block.lines
      newLine += block.lines
      continue
    }
    oldLine += block.deletions
    newLine += block.additions
    anchor = block.additions > 0 ? { side: 'new', line: newLine - 1 } : { side: 'old', line: oldLine - 1 }
  }
  return anchor
}

/** What undoing one hunk did to the tests. `onOpen` opens a test's file. */
export function HunkCheckNote({ check, onOpen }: { check: HunkCheck; onOpen: (path: string) => void }) {
  if (check.outcome === 'missed') {
    return (
      <div className="hunk-check hunk-check-missed">
        <AlertIcon size={16} />
        <span>No test fails without this change.</span>
      </div>
    )
  }
  if (check.outcome === 'needed') {
    return (
      <details className="hunk-check hunk-check-needed">
        <summary>
          <PackageIcon size={16} />
          <span>
            The code needs this change to compile: <code>{compileError(check.output ?? '')}</code>
          </span>
        </summary>
        <pre className="hunk-check-output">{check.output}</pre>
      </details>
    )
  }
  if (check.outcome === 'broke') {
    return (
      <details className="hunk-check hunk-check-broke">
        <summary>
          <XCircleIcon size={16} />
          <span>Without this change the tests do not run.</span>
        </summary>
        <pre className="hunk-check-output">{check.output}</pre>
      </details>
    )
  }
  return <CaughtNote check={check} onOpen={onOpen} />
}

function compileError(output: string): string {
  return output.split('\n')[0]!.replace(/^\s*(error: |\*\* )/, '')
}

const SHOWN_TESTS = 5

function CaughtNote({ check, onOpen }: { check: HunkCheck; onOpen: (path: string) => void }) {
  const [all, setAll] = useState(false)
  const n = check.tests.length
  const shown = all ? check.tests : check.tests.slice(0, SHOWN_TESTS)
  return (
    <div className="hunk-check hunk-check-caught">
      <CheckCircleIcon size={16} />
      <div>
        <span>
          Without this change, {n} test{n === 1 ? '' : 's'} fail{n === 1 ? 's' : ''}:
        </span>
        <ul className="hunk-check-tests">
          {shown.map((t) => (
            <li key={t.name}>
              <code>{t.name}</code>
              {t.location && (
                <button className="btn-link" onClick={() => onOpen(t.location!.replace(/:\d+$/, ''))}>
                  {t.location}
                </button>
              )}
            </li>
          ))}
          {shown.length < n && (
            <li>
              <button className="btn-link" onClick={() => setAll(true)}>
                {n - shown.length} more
              </button>
            </li>
          )}
        </ul>
      </div>
    </div>
  )
}
