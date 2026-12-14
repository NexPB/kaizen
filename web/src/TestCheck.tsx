import type { FailedTest, FileCoverage, HunkCheck, Side, TestCheck } from '@kaizen/server/types'
import type { Hunk } from '@pierre/diffs'
import { AlertIcon, BeakerIcon, CheckCircleIcon, PackageIcon, StopIcon, XCircleIcon } from '@primer/octicons-react'
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { api } from './api.ts'
import { ApprovalRequest } from './Approval.tsx'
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
  onReload: () => void
  onCommand: (command: string | null) => Promise<void>
}

/** The request that stopped the last check, which runs the check again once approved. */
export function TestCheckApproval({ check, onStart, onReload }: Pick<TestCheckProps, 'check' | 'onStart' | 'onReload'>) {
  if (!check.approval || check.running) return null
  return (
    <div className="files-approval">
      <ApprovalRequest
        approval={check.approval}
        reason={check.error}
        onDecided={(a) => (a.status === 'approved' ? onStart() : onReload())}
      />
    </div>
  )
}

/** The output under the first line of the error that ended the last check, such as the tail of a failed command. */
export function TestCheckError({ check }: Pick<TestCheckProps, 'check'>) {
  if (!check.error || check.approval || check.running) return null
  const [message, ...detail] = check.error.split('\n')
  if (detail.join('').trim() === '') return null
  return (
    <div className="flash flash-danger">
      <XCircleIcon size={16} />
      <span className="flash-message">{message}</span>
      <pre className="test-check-output">{detail.join('\n').trim()}</pre>
    </div>
  )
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
      {check.unsandboxed && (
        <span className="test-check-approval" title="agents.json turns the sandbox off: mise and the tests run without it">
          Not sandboxed
        </span>
      )}
      {check.running ? (
        <>
          <span>
            {check.measured < check.files
              ? `Running test file ${check.measured + 1} of ${check.files} with coverage…`
              : check.total === 0 && check.done === 0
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
          {check.approval?.status === 'pending' ? (
            <span className="test-check-approval">Stopped for your approval</span>
          ) : check.approval?.status === 'declined' ? (
            <span>Stopped: you declined it</span>
          ) : check.approval?.status === 'approved' ? (
            <span>Stopped for your approval, which you gave since</span>
          ) : check.error ? (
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
          {Object.keys(check.coverage).length > 0 && (
            <span className="coverage-legend" title="Hover a line number to see the test files that run it">
              <span className="coverage-swatch coverage-ran" />
              run by tests
              <span className="coverage-swatch coverage-not-ran" />
              not run
            </span>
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

/**
 * CSS for a file diff's shadow root that marks the line number of each executable new-side line its `hunks` show: a
 * green bar when a test runs it, an orange bar when none does.
 */
export function coverageCSS(coverage: FileCoverage, hunks: Hunk[], diffStyle: 'unified' | 'split'): string {
  const shown = (line: number) => hunks.some((h) => line >= h.additionStart && line < h.additionStart + h.additionCount)
  // Every selector lands in the same attribute bucket, so each one costs a check on every line number in view.
  const at = (line: number) =>
    diffStyle === 'split'
      ? `[data-additions] [data-column-number="${line}"]`
      : `[data-column-number="${line}"]:not([data-line-type=change-deletion])`
  const rule = (lines: number[], color: string) =>
    lines.length === 0 ? '' : `${lines.map(at).join(', ')} { background-image: linear-gradient(to right, ${color} 3px, transparent 3px); }\n`
  const lines = coverage.lines.filter(([line]) => shown(line))
  const ran = lines.filter(([, tests]) => tests.length > 0).map(([line]) => line)
  const notRan = lines.filter(([, tests]) => tests.length === 0).map(([line]) => line)
  return rule(ran, 'var(--bgColor-success-emphasis)') + rule(notRan, 'var(--bgColor-attention-emphasis)')
}

/** The hover text of a line number: the test files that run the line, or null when the line is not executable. */
export function coverageTitle(coverage: FileCoverage, tests: number[] | undefined): string | null {
  if (!tests) return null
  if (tests.length === 0) return 'No test runs this line'
  return [`Run by ${tests.length} test file${tests.length === 1 ? '' : 's'}:`, ...tests.map((t) => coverage.tests[t])].join('\n')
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
export function HunkCheckNote({ check, onOpen }: { check: HunkCheck; onOpen: (path: string, line?: number) => void }) {
  const covered = check.coveredBy && check.coveredBy.length > 0 && <CoveredBy files={check.coveredBy} onOpen={onOpen} />
  if (check.outcome === 'missed') {
    return (
      <div className="hunk-check hunk-check-missed">
        <AlertIcon size={16} />
        <div>
          <span>{check.coveredBy?.length === 0 ? 'No test runs these lines.' : 'No test fails without this change.'}</span>
          {covered}
        </div>
      </div>
    )
  }
  if (check.outcome === 'needed') {
    return (
      <div className="hunk-check hunk-check-needed">
        <details>
          <summary>
            <PackageIcon size={16} />
            <span>
              The code needs this change to compile: <code>{compileError(check.output ?? '')}</code>
            </span>
          </summary>
          <pre className="hunk-check-output">{check.output}</pre>
        </details>
        {covered}
      </div>
    )
  }
  if (check.outcome === 'broke') {
    return (
      <div className="hunk-check hunk-check-broke">
        <details>
          <summary>
            <XCircleIcon size={16} />
            <span>Without this change the tests do not run.</span>
          </summary>
          <pre className="hunk-check-output">{check.output}</pre>
        </details>
        {covered}
      </div>
    )
  }
  return <CaughtNote check={check} onOpen={onOpen} />
}

function compileError(output: string): string {
  return output.split('\n')[0]!.replace(/^\s*(error: |\*\* )/, '')
}

const SHOWN_TESTS = 5

/** The test files that run a hunk's lines, each a link that opens it. */
function CoveredBy({ files, onOpen }: { files: string[]; onOpen: (path: string) => void }) {
  const [all, setAll] = useState(false)
  const shown = all ? files : files.slice(0, SHOWN_TESTS)
  return (
    <div className="hunk-check-covered">
      Run by {files.length} test file{files.length === 1 ? '' : 's'}:{' '}
      {shown.map((f, i) => (
        <span key={f}>
          {i > 0 && ', '}
          <button className="btn-link" onClick={() => onOpen(f)}>
            {f}
          </button>
        </span>
      ))}
      {shown.length < files.length && (
        <>
          {', '}
          <button className="btn-link" onClick={() => setAll(true)}>
            {files.length - shown.length} more
          </button>
        </>
      )}
    </div>
  )
}

type TestGroup = { key: string; suite: string[]; path: string | null; tests: { title: string; line: number | null }[] }

// ExUnit names a test `<describe> <test>`; a describe that names a function, `get/1`, is split off to group on.
const FUNCTION_DESCRIBE = /^(\S+\/\d+) (.+)$/

/** Groups tests by their suite and file, in first-seen order, each group's tests by line. */
function groupTests(tests: FailedTest[]): TestGroup[] {
  const groups = new Map<string, TestGroup>()
  for (const test of tests) {
    const suite = test.name.split(' › ')
    let title = suite.pop()!
    const fn = suite.length > 0 ? title.match(FUNCTION_DESCRIBE) : null
    if (fn) {
      suite.push(fn[1]!)
      title = fn[2]!
    }
    const at = test.location?.match(/^(.+):(\d+)$/)
    const path = at ? at[1]! : test.location
    const key = `${suite.join(' › ')}\0${path ?? ''}`
    let group = groups.get(key)
    if (!group) groups.set(key, (group = { key, suite, path, tests: [] }))
    group.tests.push({ title, line: at ? Number(at[2]) : null })
  }
  for (const group of groups.values()) group.tests.sort((a, b) => (a.line ?? Infinity) - (b.line ?? Infinity))
  return [...groups.values()]
}

/** The first `limit` tests of `groups`, in order, without the groups left empty. */
function firstTests(groups: TestGroup[], limit: number): TestGroup[] {
  const shown: TestGroup[] = []
  for (const group of groups) {
    if (limit <= 0) break
    shown.push({ ...group, tests: group.tests.slice(0, limit) })
    limit -= group.tests.length
  }
  return shown
}

function CaughtNote({ check, onOpen }: { check: HunkCheck; onOpen: (path: string, line?: number) => void }) {
  const [all, setAll] = useState(false)
  const n = check.tests.length
  const groups = useMemo(() => groupTests(check.tests), [check.tests])
  const shown = all ? groups : firstTests(groups, SHOWN_TESTS)
  const hidden = all ? 0 : n - Math.min(n, SHOWN_TESTS)
  return (
    <div className="hunk-check hunk-check-caught">
      <CheckCircleIcon size={16} />
      <div>
        <span>
          Without this change, {n} test{n === 1 ? '' : 's'} fail{n === 1 ? 's' : ''}:
        </span>
        <ul className="hunk-check-tests">
          {shown.flatMap((group) => [
            group.suite.length > 0 && (
              <li key={group.key} className="hunk-check-suite" title={group.path ?? undefined}>
                <code>{group.suite.join(' › ')}</code>
              </li>
            ),
            ...group.tests.map((test, i) => (
              <li key={`${group.key}\0${i}`} className={group.suite.length > 0 ? 'hunk-check-test' : undefined}>
                {test.title}
                {group.path && test.line !== null && (
                  <button className="btn-link" title={`${group.path}:${test.line}`} onClick={() => onOpen(group.path!, test.line!)}>
                    L{test.line}
                  </button>
                )}
              </li>
            )),
          ])}
        </ul>
        {hidden > 0 && (
          <div className="hunk-check-more">
            <button className="btn-link" onClick={() => setAll(true)}>
              {hidden} more
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
