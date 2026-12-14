import type {
  FileCoverage,
  FileDiff as FileChange,
  FileGroup,
  GitHubThread,
  GroupingState,
  HunkCheck,
  NewReviewComment,
  ReviewComment,
  Side,
  Triage,
  ViewedChange,
} from '@kaizen/server/types'
import {
  getFiletypeFromFileName,
  preloadHighlighter,
  processFile,
  VirtualizedFileDiff,
  Virtualizer,
  type DiffLineAnnotation,
  type OnDiffLineEnterLeaveProps,
  type SelectedLineRange,
} from '@pierre/diffs'
import { FileDiff, useStableCallback, VirtualizerContext, type FileDiffOptions } from '@pierre/diffs/react'
import { useFileTreeSearch } from '@pierre/trees/react'
import {
  AlertIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CommentIcon,
  HubotIcon,
  SyncIcon,
} from '@primer/octicons-react'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { CommentBox, Composer, GitHubThreadBox, type GitHubReply } from './Comment.tsx'
import { ChangedFilesTree, TreeResizer } from './FileTree.tsx'
import { currentGroups, groupedBeforeChanges } from './groups.ts'
import { Markdown } from './Markdown.tsx'
import { coverageCSS, coverageTitle, HunkCheckNote, hunkAnchor, TestCheckApproval, TestCheckControl, TestCheckError, type TestCheckProps } from './TestCheck.tsx'
import { quoteThread } from './thread.ts'
import { toast } from './toast.ts'
import {
  indexLines,
  lineRange,
  scrollTarget,
  selectedLines,
  toAnnotationSide,
  toSelectedLineRange,
  type LineIndex,
  type Lines,
} from './lines.ts'
import { useChangedFilesTree, usePreparedPaths } from './tree.ts'

type DiffStyle = 'unified' | 'split'

const THEME = 'github-light-default'
const HIGHLIGHTER = 'highlights' as const

// Styles inside Pierre's shadow root. Pierre mixes each diff colour with the background; at 0% the Primer
// tokens set in index.css apply unchanged.
const PRIMER_CSS = `
  [data-background] :is([data-line], [data-column-number], [data-gutter-buffer], [data-no-newline]) { --mix-light: 0%; }
  [data-utility-button] { color: var(--fgColor-onEmphasis); background-color: var(--bgColor-accent-emphasis); }
`

const DIFF_STYLE_KEY = 'kaizen:diff-style'

const NO_COMMENTS: ReviewComment[] = []
const NO_THREADS: GitHubThread[] = []
const NO_CHECKS: HunkCheck[] = []

const onLine = <T extends { line: number | null }>(x: T): x is T & { line: number } => x.line !== null

/** The thread on its head lines when the diff shows them, else on the whole file. */
function anchorThread(thread: GitHubThread, index: LineIndex | null): GitHubThread {
  const { head, side, startSide } = thread
  const shown = (s: Side | null, line: number | null) => s !== null && !!index?.rows.has(`${s}:${line}`)
  if (!head || !shown(side, head.line)) return { ...thread, line: null, startSide: null, startLine: null }
  const ranged = shown(startSide, head.startLine)
  return { ...thread, line: head.line, startSide: ranged ? startSide : null, startLine: ranged ? head.startLine : null }
}

function useDiffStyle(): [DiffStyle, (style: DiffStyle) => void] {
  const [style, setStyle] = useState<DiffStyle>(() =>
    localStorage.getItem(DIFF_STYLE_KEY) === 'split' ? 'split' : 'unified',
  )
  const save = (next: DiffStyle) => {
    localStorage.setItem(DIFF_STYLE_KEY, next)
    setStyle(next)
  }
  return [style, save]
}

/**
 * Where the comment composer opens: the lines picked in one file, or the whole file when `lines` is null.
 * `githubThreadId` names the thread the comment answers.
 */
type Selection = { path: string; lines: Lines | null; githubThreadId?: string }

/**
 * `runId` is the round these files are the diff of, null for the PR's diff. `focusComment` or `focusThread` is
 * scrolled into view and highlighted. A file is viewed when `viewed` holds its digest, and changed since viewed when `viewed` holds
 * another digest of its path from the same view. `triage` is the triage agent's work, null where it does not run.
 * Without `onViewed`, files have no Viewed checkbox and no progress. `githubThreads` are shown on their `head` lines
 * where the diff shows them, else above the diff of their file. `githubReplyOf` and `onFollowUp` act on the agent's
 * reply to a comment, as in the Rounds tab. `testCheck` shows the test check's control and, under each hunk it checked,
 * which tests fail without it; its hunks must be of `files`. `grouping` is the grouping agent's work, shown as a list of
 * groups that narrows the files to one; `onGroup` starts the agent. Both are absent where it does not run.
 */
type Props = {
  files: FileChange[]
  runId: number | null
  comments: ReviewComment[]
  githubThreads?: GitHubThread[]
  roundOf: (runId: number) => number
  focusComment: number | null
  focusThread?: string | null
  viewed: ViewedChange[]
  triage?: Triage | null
  onAdd: (comment: NewReviewComment) => Promise<void>
  onDelete: (id: number) => void
  onEdit: (id: number, body: string) => Promise<void>
  onViewed?: (change: ViewedChange, viewed: boolean) => void
  onOpen: (path: string, line?: number) => Promise<void>
  githubReplyOf?: (comment: ReviewComment) => GitHubReply | undefined
  onFollowUp?: (comment: ReviewComment, body: string) => Promise<void>
  testCheck?: TestCheckProps | null
  grouping?: GroupingState | null
  onGroup?: () => void
}

export function FilesChanged(props: Props) {
  const { files, runId, comments, githubThreads = NO_THREADS, roundOf, focusComment, focusThread = null, viewed } = props
  const { triage = null, onAdd, onDelete, onEdit, onViewed, onOpen, githubReplyOf, onFollowUp, testCheck = null } = props
  const { grouping = null, onGroup } = props
  const [selection, setSelection] = useState<Selection | null>(null)
  // Held outside state so typing re-renders only the composer.
  const draft = useRef('')
  const [diffStyle, setDiffStyle] = useDiffStyle()
  const byPath = useMemo(() => Map.groupBy(comments, (c) => c.path), [comments])
  const threadsByPath = useMemo(() => Map.groupBy(githubThreads, (t) => t.path), [githubThreads])
  const hunkChecks = testCheck?.check.hunks
  const checksByPath = useMemo(() => Map.groupBy(hunkChecks ?? [], (h) => h.path), [hunkChecks])
  const coverage = testCheck?.check.coverage
  const highlighterReady = useHighlighter(files)
  const viewedDigests = useMemo(() => new Set(viewed.map((v) => v.digest)), [viewed])
  const viewedCount = files.filter((f) => viewedDigests.has(f.digest)).length
  const viewedPaths = useMemo(
    () => new Set(viewed.filter((v) => v.runId === runId).map((v) => v.path)),
    [viewed, runId],
  )
  const skipReasons = useMemo(() => new Map(triage?.skipped.map((s) => [s.digest, s.reason])), [triage])
  const skippedCount = files.filter((f) => skipReasons.has(f.digest)).length
  const grouped = grouping?.grouping ?? null
  const groups = useMemo(() => grouped && currentGroups(grouped, files), [grouped, files])
  const [picked, setPicked] = useState<{ createdAt: string; index: number } | null>(null)
  const groupIndex =
    groups && picked && picked.createdAt === grouped!.createdAt && picked.index < groups.length ? picked.index : null
  const group = groupIndex === null ? null : groups![groupIndex]!
  const groupFiles = useMemo(() => {
    if (!group) return files
    const paths = new Set(group.paths)
    return files.filter((f) => paths.has(f.path))
  }, [files, group])
  const prepared = usePreparedPaths(groupFiles)
  const pick = useStableCallback((path: string) => {
    document.querySelector(`[data-file="${CSS.escape(path)}"]`)?.scrollIntoView({ block: 'start' })
  })
  const { model: tree, reveal } = useChangedFilesTree(groupFiles, prepared, pick)
  const search = useFileTreeSearch(tree)
  const filter = search.value ? search.matchingPaths : null
  const shown = useMemo(() => {
    const byFile = new Map(groupFiles.map((f) => [f.path, f]))
    const matching = filter && new Set(filter)
    return prepared.paths.flatMap((path) => {
      const file = byFile.get(path)
      return file && (!matching || matching.has(path)) ? [file] : []
    })
  }, [groupFiles, prepared, filter])
  const deleted = useMemo(() => new Set(files.filter((f) => f.status === 'deleted').map((f) => f.path)), [files])
  const list = useRef<HTMLDivElement>(null)
  useFileAtTop(list, shown, highlighterReady, reveal)
  const toggleViewed = useStableCallback((path: string) => {
    const file = files.find((f) => f.path === path)
    if (file && onViewed) onViewed({ path, digest: file.digest, runId }, !viewedDigests.has(file.digest))
  })
  const isViewed = useStableCallback((path: string) => {
    const file = files.find((f) => f.path === path)
    return !!file && viewedDigests.has(file.digest)
  })
  useFileKeys(list, isViewed, toggleViewed)
  useFirstUnviewed(highlighterReady && focusComment === null && focusThread === null, shown, isViewed, pick)

  const saveDraft = useCallback((body: string) => {
    draft.current = body
  }, [])

  // A new selection keeps the open draft; clearing the selection drops it.
  function select(path: string, lines: Lines | null) {
    setSelection(lines && { path, lines })
    if (!lines) draft.current = ''
  }

  function selectFile(path: string) {
    setSelection({ path, lines: null })
  }

  function addThread(thread: GitHubThread) {
    const { path, side, line, startSide, startLine, id } = thread
    setSelection({ path, lines: line === null ? null : { side, line, startSide, startLine }, githubThreadId: id })
    draft.current = quoteThread(thread)
  }

  async function add(comment: NewReviewComment) {
    await onAdd(comment)
    setSelection(null)
    draft.current = ''
  }

  function open(path: string, line?: number) {
    onOpen(path, line).catch((e: Error) => toast(e.message))
  }

  function pickGroup(index: number | null) {
    setPicked(index === null || !grouped ? null : { createdAt: grouped.createdAt, index })
    if (list.current && list.current.getBoundingClientRect().top < 0) list.current.scrollIntoView({ block: 'start' })
  }

  return (
    <WindowVirtualizer>
      <div className="files-toolbar">
        {onViewed && <ViewedProgress viewed={viewedCount} total={files.length} />}
        {triage && <TriageNote triage={triage} skipped={skippedCount} />}
        {testCheck && <TestCheckControl {...testCheck} />}
        <div className="segmented" role="group" aria-label="Diff view">
          {(['unified', 'split'] as const).map((style) => (
            <button key={style} className="segmented-item" aria-pressed={diffStyle === style} onClick={() => setDiffStyle(style)}>
              {style === 'unified' ? 'Unified' : 'Split'}
            </button>
          ))}
        </div>
      </div>
      {testCheck && <TestCheckApproval {...testCheck} />}
      {testCheck && <TestCheckError {...testCheck} />}
      <div className="files-layout">
        <div className="files-side">
          <TreeResizer />
          <div className="files-side-sticky">
            {grouping && onGroup && <GroupHeader state={grouping} onGroup={onGroup} />}
            {groups && (
              <GroupList groups={groups} files={files} viewed={viewedDigests} selected={groupIndex} onSelect={pickGroup} />
            )}
            <ChangedFilesTree model={tree} deleted={deleted} onPick={pick} onOpen={open} />
          </div>
        </div>
        <div className="files-list" ref={list}>
          {grouped && (
            <GroupSummary
              kicker={
                group
                  ? `Group ${groupIndex! + 1} of ${groups!.length} · ${groupFiles.filter((f) => viewedDigests.has(f.digest)).length} of ${groupFiles.length} files viewed`
                  : 'What this pull request does'
              }
              label={group?.label ?? null}
              summary={group ? group.summary || 'Files the agent did not group.' : grouped.summary}
              stale={groupedBeforeChanges(grouped, files)}
            />
          )}
          {highlighterReady && shown.map((file) => (
            <FileView
              key={file.path}
              file={file}
              diffStyle={diffStyle}
              comments={byPath.get(file.path) ?? NO_COMMENTS}
              githubThreads={threadsByPath.get(file.path) ?? NO_THREADS}
              hunkChecks={checksByPath.get(file.path) ?? NO_CHECKS}
              coverage={coverage?.[file.path]}
              onOpen={open}
              selection={selection?.path === file.path ? selection : null}
              draft={draft}
              onDraft={saveDraft}
              roundOf={roundOf}
              focusComment={focusComment}
              focusThread={focusThread}
              viewed={viewedDigests.has(file.digest)}
              changed={!viewedDigests.has(file.digest) && viewedPaths.has(file.path)}
              skipReason={skipReasons.get(file.digest) ?? null}
              onSelect={(lines) => select(file.path, lines)}
              onSelectFile={() => selectFile(file.path)}
              onAddThread={addThread}
              onAdd={add}
              onDelete={onDelete}
              onEdit={onEdit}
              githubReplyOf={githubReplyOf}
              onFollowUp={onFollowUp}
              onViewed={onViewed && ((next) => onViewed({ path: file.path, digest: file.digest, runId }, next))}
            />
          ))}
        </div>
      </div>
    </WindowVirtualizer>
  )
}

/** Calls `onTop` with the file whose box crosses the top of the window, as the reviewer scrolls. */
function useFileAtTop(
  list: RefObject<HTMLElement | null>,
  files: FileChange[],
  enabled: boolean,
  onTop: (path: string) => void,
) {
  useEffect(() => {
    if (!enabled || !list.current) return
    const atTop = new Set<string>()
    // A band one percent of the window tall at its top edge; in the gap between two files it holds none.
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const path = (entry.target as HTMLElement).dataset.file!
          if (entry.isIntersecting) atTop.add(path)
          else atTop.delete(path)
        }
        const top = files.find((f) => atTop.has(f.path))
        if (top) onTop(top.path)
      },
      { rootMargin: '0px 0px -99% 0px' },
    )
    for (const file of list.current.querySelectorAll<HTMLElement>('[data-file]')) observer.observe(file)
    return () => observer.disconnect()
  }, [list, files, enabled, onTop])
}

/**
 * Once, when `enabled` and the window is still at the top, scrolls to the first file of `files` not viewed, if a file
 * before it is viewed: a reviewer back on the PR resumes where they stopped.
 */
function useFirstUnviewed(
  enabled: boolean,
  files: FileChange[],
  isViewed: (path: string) => boolean,
  scrollTo: (path: string) => void,
) {
  const done = useRef(false)
  useEffect(() => {
    if (!enabled || done.current) return
    done.current = true
    const first = files.findIndex((f) => !isViewed(f.path))
    if (first > 0 && window.scrollY === 0) scrollTo(files[first]!.path)
  }, [enabled, files, isViewed, scrollTo])
}

const KEYS_HINT = 'j / k: next or previous file · n: next unviewed file · v: mark the top file viewed'

/** Moves between the files under `list` and marks them viewed from the keyboard; see `KEYS_HINT`. */
function useFileKeys(
  list: RefObject<HTMLElement | null>,
  isViewed: (path: string) => boolean,
  toggleViewed: (path: string) => void,
) {
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented || !list.current) return
      if ((event.target as HTMLElement).closest('input, textarea, select, [contenteditable]')) return
      if (!['j', 'k', 'n', 'v'].includes(event.key)) return
      const files = [...list.current.querySelectorAll<HTMLElement>('[data-file]')]
      if (files.length === 0) return
      const tops = files.map((f) => f.getBoundingClientRect().top)
      // The file at the top of the window: the last one that starts at or above it, -1 above the first file.
      const current = tops.findLastIndex((top) => top <= 8)
      let target: number | undefined
      if (event.key === 'j') target = current + 1
      if (event.key === 'k') target = current > 0 && tops[current]! > -8 ? current - 1 : Math.max(current, 0)
      if (event.key === 'n') target = files.findIndex((f, i) => i > current && !isViewed(f.dataset.file!))
      if (event.key === 'v') toggleViewed(files[Math.max(current, 0)]!.dataset.file!)
      if (target !== undefined && files[target]) files[target].scrollIntoView({ block: 'start' })
      event.preventDefault()
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [list, isViewed, toggleViewed])
}

function ViewedProgress({ viewed, total }: { viewed: number; total: number }) {
  return (
    <div className="files-progress" title={KEYS_HINT}>
      <span className="progress" aria-hidden="true">
        <span className="progress-fill" style={{ width: `${total ? (viewed / total) * 100 : 0}%` }} />
      </span>
      <span>
        <strong>{viewed}</strong> / {total} files viewed
      </span>
    </div>
  )
}

function TriageNote({ triage, skipped }: { triage: Triage; skipped: number }) {
  if (!triage.running && !triage.error && skipped === 0) return null
  return (
    <p className="files-triage" title={triage.error ?? undefined}>
      <HubotIcon size={16} />
      {triage.running
        ? 'Agent is checking off files that need no review…'
        : triage.error
          ? 'Agent could not sort the files. Reload to try again.'
          : `Agent checked off ${skipped} file${skipped === 1 ? '' : 's'} that need no review`}
    </p>
  )
}

/** Before the first grouping, a button that starts the agent; after it, a "Groups" heading with a regroup button. */
function GroupHeader({ state, onGroup }: { state: GroupingState; onGroup: () => void }) {
  const error = state.error && !state.running && (
    <p className="file-groups-error" title={state.error}>
      Agent could not group the files
    </p>
  )
  if (!state.grouping) {
    return (
      <div className="file-groups-start">
        <button className="btn btn-sm" disabled={state.running} onClick={onGroup}>
          <HubotIcon size={16} />
          {state.running ? 'Grouping…' : 'Group by intent'}
        </button>
        {error}
      </div>
    )
  }
  return (
    <div className="file-groups-head">
      <h2>Groups</h2>
      {state.running && <span className="file-groups-running">Regrouping…</span>}
      <button
        className="btn btn-sm btn-invisible btn-icon"
        disabled={state.running}
        aria-label="Regroup"
        title="Ask the agent to group the files again"
        onClick={onGroup}
      >
        <SyncIcon size={16} />
      </button>
      {error}
    </div>
  )
}

type GroupListProps = {
  groups: FileGroup[]
  files: FileChange[]
  viewed: ReadonlySet<string>
  selected: number | null
  onSelect: (index: number | null) => void
}

/** The groups in review order under an "All files" row, each with how many of its files are viewed. */
function GroupList({ groups, files, viewed, selected, onSelect }: GroupListProps) {
  const digestOf = new Map(files.map((f) => [f.path, f.digest]))
  const viewedIn = (paths: string[]) => paths.filter((p) => viewed.has(digestOf.get(p)!)).length
  return (
    <nav className="file-groups" aria-label="Groups">
      <GroupRow label="All files" viewed={viewedIn([...digestOf.keys()])} total={files.length} current={selected === null} onClick={() => onSelect(null)} />
      {groups.map((g, i) => (
        <GroupRow key={i} label={g.label} viewed={viewedIn(g.paths)} total={g.paths.length} current={selected === i} onClick={() => onSelect(i)} />
      ))}
    </nav>
  )
}

type GroupRowProps = { label: string; viewed: number; total: number; current: boolean; onClick: () => void }

function GroupRow({ label, viewed, total, current, onClick }: GroupRowProps) {
  return (
    <button className="file-group" aria-current={current || undefined} title={label} onClick={onClick}>
      <span className="file-group-label">{label}</span>
      <span className="file-group-count" aria-label={`${viewed} of ${total} files viewed`}>
        {viewed === total && <CheckIcon size={16} />}
        {viewed} / {total}
      </span>
    </button>
  )
}

type GroupSummaryProps = { kicker: string; label: string | null; summary: string; stale: boolean }

/** The summary above the diff list: a group's heading and summary, or the PR's summary when `label` is null. */
function GroupSummary({ kicker, label, summary, stale }: GroupSummaryProps) {
  return (
    <section className="file-group-summary">
      <p className="file-group-kicker">{kicker}</p>
      {label && <h2>{label}</h2>}
      {summary && (
        <div className="markdown file-group-lead">
          <Markdown>{summary}</Markdown>
        </div>
      )}
      {stale && (
        <p className="file-group-stale">
          <AlertIcon size={16} />
          Grouped before the latest changes
        </p>
      )}
    </section>
  )
}

/**
 * True once the theme and the files' languages have loaded. A file that mounts before then has no height,
 * so the virtualizer counts every file as on screen and renders them all.
 */
function useHighlighter(files: FileChange[]): boolean {
  const langs = useMemo(() => [...new Set(files.map((f) => getFiletypeFromFileName(f.path)))].sort(), [files])
  const key = langs.join(' ')
  const [loaded, setLoaded] = useState<string | null>(null)
  useEffect(() => {
    let current = true
    // A failed load still shows the files, unhighlighted.
    preloadHighlighter({ themes: [THEME], langs, preferredHighlighter: HIGHLIGHTER }).finally(
      () => current && setLoaded(key),
    )
    return () => {
      current = false
    }
  }, [langs, key])
  return loaded === key
}

/** Renders only the diff lines near the window's viewport. */
function WindowVirtualizer({ children }: { children: ReactNode }) {
  const [virtualizer] = useState(() => new Virtualizer())
  // A new ref callback on each render would reattach, and cleanUp() forgets every connected file.
  const attach = useCallback(() => {
    virtualizer.setup(document)
    return () => virtualizer.cleanUp()
  }, [virtualizer])
  return (
    <VirtualizerContext.Provider value={virtualizer}>
      <div ref={attach}>{children}</div>
    </VirtualizerContext.Provider>
  )
}

/** The hunk checks, comments and GitHub threads that end on one line, and whether the composer opens under it. */
type Thread = { checks: HunkCheck[]; github: GitHubThread[]; comments: ReviewComment[]; composing: boolean }

type FileViewProps = {
  file: FileChange
  diffStyle: DiffStyle
  comments: ReviewComment[]
  githubThreads: GitHubThread[]
  hunkChecks: HunkCheck[]
  coverage: FileCoverage | undefined
  onOpen: (path: string, line?: number) => void
  selection: Selection | null
  draft: RefObject<string>
  onDraft: (body: string) => void
  roundOf: (runId: number) => number
  focusComment: number | null
  focusThread: string | null
  viewed: boolean
  changed: boolean
  skipReason: string | null
  onSelect: (lines: Lines | null) => void
  onSelectFile: () => void
  onAddThread: (thread: GitHubThread) => void
  onAdd: (comment: NewReviewComment) => Promise<void>
  onDelete: (id: number) => void
  onEdit: (id: number, body: string) => Promise<void>
  githubReplyOf: ((comment: ReviewComment) => GitHubReply | undefined) | undefined
  onFollowUp: ((comment: ReviewComment, body: string) => Promise<void>) | undefined
  onViewed: ((viewed: boolean) => void) | undefined
}

function FileView(props: FileViewProps) {
  const { file, diffStyle, comments, githubThreads, selection, draft, roundOf, focusComment, focusThread } = props
  const { viewed, changed, skipReason, hunkChecks, coverage, onOpen } = props
  const { onDraft, onSelect, onSelectFile, onAddThread, onAdd, onDelete, onEdit, onViewed, githubReplyOf, onFollowUp } = props
  const holdsFocus = comments.some((c) => c.id === focusComment) || githubThreads.some((t) => t.id === focusThread)
  const [open, setOpen] = useState(!viewed || holdsFocus)
  const [wasViewed, setWasViewed] = useState(viewed)
  if (viewed !== wasViewed) {
    setWasViewed(viewed)
    setOpen(!viewed || holdsFocus)
  }
  // GitHub's threads arrive after the files.
  const [heldFocus, setHeldFocus] = useState(holdsFocus)
  if (holdsFocus !== heldFocus) {
    setHeldFocus(holdsFocus)
    if (holdsFocus) setOpen(true)
  }
  const article = useRef<HTMLElement>(null)
  const instance = useRef<VirtualizedFileDiff<Thread> | null>(null)
  const pendingScroll = useRef<number | null>(null)
  const diff = useMemo(() => (file.binary ? null : (processFile(file.patch) ?? null)), [file.binary, file.patch])
  const index = useMemo(() => diff && indexLines(diff), [diff])
  const anchored = useMemo(() => githubThreads.map((t) => anchorThread(t, index)), [githubThreads, index])
  const added = diff?.hunks.reduce((sum, h) => sum + h.additionLines, 0) ?? 0
  const removed = diff?.hunks.reduce((sum, h) => sum + h.deletionLines, 0) ?? 0

  const pick = useStableCallback((range: SelectedLineRange | null) => {
    onSelect(range && index && selectedLines(range, index))
  })

  // Lines far from the viewport are not rendered, so a linked comment is reached through Pierre's scroll.
  const focused = comments.find((c) => c.id === focusComment) ?? anchored.find((t) => t.id === focusThread)
  const focusLine = focused && onLine(focused) && index ? scrollTarget(focused, index) : null
  const focusFile = focused?.line === null
  useEffect(() => {
    if (focusFile) article.current?.scrollIntoView({ block: 'start' })
  }, [focusFile])
  // A collapsed file's diff is unmounted, and so is the instance it rendered with.
  useEffect(() => {
    if (!open) instance.current = null
  }, [open])
  useEffect(() => {
    if (focusLine === null) return
    const later = () => {
      pendingScroll.current = focusLine
      article.current?.scrollIntoView({ block: 'start' })
    }
    // Pierre cancels the scroll in a diff that has not laid out yet.
    if (instance.current) instance.current.scrollToLine(focusLine, 'center', (r) => r === 'cancelled' && later())
    else later()
  }, [focusLine])
  const css = useMemo(
    () => PRIMER_CSS + (coverage && diff ? coverageCSS(coverage, diff.hunks, diffStyle) : ''),
    [coverage, diff, diffStyle],
  )
  const ranBy = useMemo(() => coverage && new Map(coverage.lines), [coverage])
  const showCoverage = useStableCallback(({ annotationSide, lineNumber, numberElement }: OnDiffLineEnterLeaveProps) => {
    const title = annotationSide === 'additions' && coverage && ranBy && coverageTitle(coverage, ranBy.get(lineNumber))
    if (title) numberElement.title = title
  })
  const rendered = useStableCallback((_: HTMLElement, rendered: unknown) => {
    if (!(rendered instanceof VirtualizedFileDiff)) return
    instance.current = rendered
    if (pendingScroll.current !== null) rendered.scrollToLine(pendingScroll.current, 'center', () => {})
    pendingScroll.current = null
  })
  const options = useMemo<FileDiffOptions<Thread, undefined>>(
    () => ({
      theme: THEME,
      themeType: 'light',
      preferredHighlighter: HIGHLIGHTER,
      diffStyle,
      diffIndicators: 'classic',
      overflow: 'wrap',
      unsafeCSS: css,
      disableFileHeader: true,
      enableLineSelection: true,
      enableGutterUtility: true,
      onGutterUtilityClick: pick,
      onLineSelectionEnd: pick,
      onLineEnter: showCoverage,
      onPostRender: rendered,
    }),
    [diffStyle, css, pick, showCoverage, rendered],
  )

  // An added or deleted file is one hunk, so its check is shown above the diff instead of under its last line.
  const wholeFileChange = file.status === 'added' || file.status === 'deleted'
  const fileChecks = wholeFileChange ? hunkChecks : NO_CHECKS
  const annotations = useMemo(() => {
    const threads = new Map<string, DiffLineAnnotation<Thread>>()
    const at = ({ side, line }: Pick<Lines, 'side' | 'line'>) => {
      const key = `${side}:${line}`
      if (!threads.has(key)) {
        const metadata = { checks: [], github: [], comments: [], composing: false }
        threads.set(key, { side: toAnnotationSide(side), lineNumber: line, metadata })
      }
      return threads.get(key)!.metadata
    }
    if (!wholeFileChange) {
      for (const check of hunkChecks) {
        const hunk = diff?.hunks[check.hunk]
        if (hunk) at(hunkAnchor(hunk)).checks.push(check)
      }
    }
    for (const thread of anchored.filter(onLine)) at(thread).github.push(thread)
    for (const comment of comments.filter(onLine)) at(comment).comments.push(comment)
    if (selection?.lines) at(selection.lines).composing = true
    return [...threads.values()]
  }, [wholeFileChange, hunkChecks, diff, anchored, comments, selection])

  // Pierre reads undefined as an uncontrolled selection: it then keeps a stale highlight and re-renders the whole file.
  const selected = useMemo(() => (selection?.lines ? toSelectedLineRange(selection.lines) : null), [selection])
  const fileThreads = anchored.filter((t) => t.line === null)
  const unanchored = useMemo(() => new Map(githubThreads.map((t) => [t.id, t])), [githubThreads])
  const fileComments = comments.filter((c) => c.line === null)
  const composingFile = selection !== null && selection.lines === null
  const fromThread = useMemo(
    () => new Map(comments.flatMap((c) => (c.githubThreadId ? [[c.githubThreadId, c] as const] : []))),
    [comments],
  )

  // A thread the diff cannot show on its lines names them on the commit it was left on.
  const threadBox = (t: GitHubThread) => {
    const left = unanchored.get(t.id)!
    const offDiff = t.line === null && left.line !== null
    return (
      <GitHubThreadBox
        key={t.id}
        thread={offDiff ? left : t}
        showCommit={offDiff}
        focused={t.id === focusThread}
        fold
        added={fromThread.get(t.id)}
        roundOf={roundOf}
        onAdd={t.resolved || selection?.githubThreadId === t.id ? undefined : () => onAddThread(t)}
      />
    )
  }
  const commentBox = (c: ReviewComment) => (
    <CommentBox
      key={c.id}
      comment={c}
      roundOf={roundOf}
      focused={c.id === focusComment}
      githubReply={githubReplyOf?.(c)}
      onFollowUp={onFollowUp && ((body) => onFollowUp(c, body))}
      onDelete={onDelete}
      onEdit={onEdit}
    />
  )
  const wholeFile = { side: file.status === 'deleted' ? 'old' : 'new', line: null, startSide: null, startLine: null } as const
  const composer = selection && (
    <Composer
      key={selection.lines ? `${selection.lines.startSide}${selection.lines.startLine}:${selection.lines.side}${selection.lines.line}` : 'file'}
      range={selection.lines && lineRange(selection.lines)}
      initialBody={draft.current}
      onBody={onDraft}
      onSubmit={(body) =>
        onAdd({ ...(selection.lines ?? wholeFile), path: file.path, body, githubThreadId: selection.githubThreadId })
      }
      onCancel={() => onSelect(null)}
      kinds
    />
  )

  return (
    <article ref={article} data-file={file.path} className={`file ${open ? '' : 'file-collapsed'}`}>
      <header className="file-header">
        <button
          className="btn btn-invisible btn-sm"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          aria-label={open ? 'Collapse file' : 'Expand file'}
        >
          {open ? <ChevronDownIcon size={16} /> : <ChevronRightIcon size={16} />}
        </button>
        <span className="diffstat">
          <span className="add">+{added}</span>
          <span className="del">−{removed}</span>
        </span>
        <span className="file-path">
          {file.status === 'renamed' ? (
            <>
              <PathText path={file.oldPath} /> → <PathText path={file.path} />
            </>
          ) : (
            <PathText path={file.path} />
          )}
        </span>
        {file.status !== 'modified' && <span className="label">{file.status}</span>}
        {changed && <span className="label label-attention">Changed since last view</span>}
        {skipReason && (
          <span className="file-skip" title={`The agent checked this off: ${skipReason}`}>
            <HubotIcon size={16} />
            <span className="file-skip-reason">{skipReason}</span>
          </span>
        )}
        <div className="file-actions">
          <button
            className="btn btn-invisible btn-sm file-comment"
            aria-label="Comment on this file"
            title="Comment on this file"
            onClick={() => {
              setOpen(true)
              onSelectFile()
            }}
          >
            <CommentIcon size={16} />
          </button>
          {onViewed && (
            <label className="file-viewed">
              <input
                type="checkbox"
                checked={viewed}
                onChange={(e) => onViewed(e.target.checked)}
              />
              Viewed
            </label>
          )}
        </div>
      </header>
      {open && (fileChecks.length > 0 || fileThreads.length > 0 || fileComments.length > 0 || composingFile) && (
        <div className="thread thread-file">
          {fileChecks.map((c) => <HunkCheckNote key={c.hunk} check={c} onOpen={onOpen} />)}
          {fileThreads.map(threadBox)}
          {fileComments.map(commentBox)}
          {composingFile && composer}
        </div>
      )}
      {open && file.binary && <p className="file-note">Binary file not shown.</p>}
      {open && diff?.hunks.length === 0 && <p className="file-note">File renamed without changes.</p>}
      {open && diff && diff.hunks.length > 0 && (
        <FileDiff<Thread>
          className="diff"
          fileDiff={diff}
          options={options}
          selectedLines={selected}
          lineAnnotations={annotations}
          renderAnnotation={({ metadata }) => (
            <div className="thread">
              {metadata.checks.map((c) => <HunkCheckNote key={c.hunk} check={c} onOpen={onOpen} />)}
              {metadata.github.map(threadBox)}
              {metadata.comments.map(commentBox)}
              {metadata.composing && composer}
            </div>
          )}
        />
      )}
    </article>
  )
}

/** Lets a long path wrap only after a slash. */
function PathText({ path }: { path: string }) {
  return path.split('/').map((part, i, parts) => (
    <Fragment key={i}>
      {part}
      {i < parts.length - 1 && (
        <>
          /<wbr />
        </>
      )}
    </Fragment>
  ))
}
