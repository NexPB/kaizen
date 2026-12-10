import type { FileDiff as FileChange, NewReviewComment, ReviewComment, Triage, ViewedChange } from '@kaizen/server/types'
import {
  getFiletypeFromFileName,
  preloadHighlighter,
  processFile,
  VirtualizedFileDiff,
  Virtualizer,
  type DiffLineAnnotation,
  type SelectedLineRange,
} from '@pierre/diffs'
import { FileDiff, useStableCallback, VirtualizerContext, type FileDiffOptions } from '@pierre/diffs/react'
import { useFileTreeSearch } from '@pierre/trees/react'
import { AlertIcon, ChevronDownIcon, ChevronRightIcon, HubotIcon, SidebarCollapseIcon, SidebarExpandIcon } from '@primer/octicons-react'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { CommentBox, Composer } from './Comment.tsx'
import { ChangedFilesTree } from './FileTree.tsx'
import {
  indexLines,
  lineRange,
  scrollTarget,
  selectedLines,
  toAnnotationSide,
  toSelectedLineRange,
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
const TREE_KEY = 'kaizen:file-tree'

const NO_COMMENTS: ReviewComment[] = []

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

function useStoredFlag(key: string, initial: boolean): [boolean, (value: boolean) => void] {
  const [value, setValue] = useState(() => {
    const stored = localStorage.getItem(key)
    return stored === null ? initial : stored === 'true'
  })
  const save = (next: boolean) => {
    localStorage.setItem(key, String(next))
    setValue(next)
  }
  return [value, save]
}

/** The lines picked in one file, where the comment composer opens. */
type Selection = Lines & { path: string }

/**
 * `runId` is the round these files are the diff of, null for the PR's diff. `focusComment` is scrolled into view
 * and highlighted. A file is viewed when `viewed` holds its digest, and changed since viewed when `viewed` holds
 * another digest of its path from the same view. `triage` is the triage agent's work, null where it does not run.
 * Without `onViewed`, files have no Viewed checkbox and no progress.
 */
type Props = {
  files: FileChange[]
  runId: number | null
  comments: ReviewComment[]
  roundOf: (runId: number) => number
  focusComment: number | null
  viewed: ViewedChange[]
  triage?: Triage | null
  onAdd: (comment: NewReviewComment) => Promise<void>
  onDelete: (id: number) => void
  onViewed?: (change: ViewedChange, viewed: boolean) => void
  onOpen: (path: string) => Promise<void>
}

export function FilesChanged(props: Props) {
  const { files, runId, comments, roundOf, focusComment, viewed, triage = null, onAdd, onDelete, onViewed, onOpen } = props
  const [selection, setSelection] = useState<Selection | null>(null)
  // Held outside state so typing re-renders only the composer.
  const draft = useRef('')
  const [diffStyle, setDiffStyle] = useDiffStyle()
  const byPath = useMemo(() => Map.groupBy(comments, (c) => c.path), [comments])
  const highlighterReady = useHighlighter(files)
  const viewedDigests = useMemo(() => new Set(viewed.map((v) => v.digest)), [viewed])
  const viewedCount = files.filter((f) => viewedDigests.has(f.digest)).length
  const viewedPaths = useMemo(
    () => new Set(viewed.filter((v) => v.runId === runId).map((v) => v.path)),
    [viewed, runId],
  )
  const skipReasons = useMemo(() => new Map(triage?.skipped.map((s) => [s.digest, s.reason])), [triage])
  const skippedCount = files.filter((f) => skipReasons.has(f.digest)).length
  const [treeShown, setTreeShown] = useStoredFlag(TREE_KEY, true)
  const [openError, setOpenError] = useState<string | null>(null)
  const prepared = usePreparedPaths(files)
  const pick = useStableCallback((path: string) => {
    document.querySelector(`[data-file="${CSS.escape(path)}"]`)?.scrollIntoView({ block: 'start' })
  })
  const { model: tree, reveal } = useChangedFilesTree(files, prepared, pick)
  const search = useFileTreeSearch(tree)
  const filter = treeShown && search.value ? search.matchingPaths : null
  const shown = useMemo(() => {
    const byFile = new Map(files.map((f) => [f.path, f]))
    const matching = filter && new Set(filter)
    return prepared.paths.flatMap((path) => {
      const file = byFile.get(path)
      return file && (!matching || matching.has(path)) ? [file] : []
    })
  }, [files, prepared, filter])
  const deleted = useMemo(() => new Set(files.filter((f) => f.status === 'deleted').map((f) => f.path)), [files])
  const list = useRef<HTMLDivElement>(null)
  useFileAtTop(list, shown, treeShown && highlighterReady, reveal)

  function select(path: string, lines: Lines | null) {
    setSelection(lines && { ...lines, path })
    draft.current = ''
  }

  async function add(comment: NewReviewComment) {
    await onAdd(comment)
    setSelection(null)
    draft.current = ''
  }

  function open(path: string) {
    setOpenError(null)
    onOpen(path).catch((e: Error) => setOpenError(e.message))
  }

  return (
    <WindowVirtualizer>
      <div className="files-toolbar">
        <button
          className="btn btn-invisible btn-sm files-tree-toggle"
          aria-pressed={treeShown}
          aria-label={treeShown ? 'Hide file tree' : 'Show file tree'}
          title={treeShown ? 'Hide file tree' : 'Show file tree'}
          onClick={() => setTreeShown(!treeShown)}
        >
          {treeShown ? <SidebarCollapseIcon size={16} /> : <SidebarExpandIcon size={16} />}
        </button>
        {onViewed && <ViewedProgress viewed={viewedCount} total={files.length} />}
        {triage && <TriageNote triage={triage} skipped={skippedCount} />}
        <div className="segmented" role="group" aria-label="Diff view">
          {(['unified', 'split'] as const).map((style) => (
            <button key={style} className="segmented-item" aria-pressed={diffStyle === style} onClick={() => setDiffStyle(style)}>
              {style === 'unified' ? 'Unified' : 'Split'}
            </button>
          ))}
        </div>
      </div>
      {openError && (
        <p className="flash flash-danger">
          <AlertIcon size={16} />
          <span className="flash-message">{openError}</span>
        </p>
      )}
      <div className={treeShown ? 'files-layout' : undefined}>
        {treeShown && <ChangedFilesTree model={tree} deleted={deleted} onPick={pick} onOpen={open} />}
        <div className="files-list" ref={list}>
          {highlighterReady && shown.map((file) => (
            <FileView
              key={file.path}
              file={file}
              diffStyle={diffStyle}
              comments={byPath.get(file.path) ?? NO_COMMENTS}
              selection={selection?.path === file.path ? selection : null}
              draft={draft}
              roundOf={roundOf}
              focusComment={focusComment}
              viewed={viewedDigests.has(file.digest)}
              changed={!viewedDigests.has(file.digest) && viewedPaths.has(file.path)}
              skipReason={skipReasons.get(file.digest) ?? null}
              onSelect={(lines) => select(file.path, lines)}
              onAdd={add}
              onDelete={onDelete}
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

function ViewedProgress({ viewed, total }: { viewed: number; total: number }) {
  return (
    <div className="files-progress">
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

/** The comments that end on one line, and whether the composer opens under it. */
type Thread = { comments: ReviewComment[]; composing: boolean }

type FileViewProps = {
  file: FileChange
  diffStyle: DiffStyle
  comments: ReviewComment[]
  selection: Lines | null
  draft: RefObject<string>
  roundOf: (runId: number) => number
  focusComment: number | null
  viewed: boolean
  changed: boolean
  skipReason: string | null
  onSelect: (lines: Lines | null) => void
  onAdd: (comment: NewReviewComment) => Promise<void>
  onDelete: (id: number) => void
  onViewed: ((viewed: boolean) => void) | undefined
}

function FileView(props: FileViewProps) {
  const { file, diffStyle, comments, selection, draft, roundOf, focusComment, viewed, changed, skipReason } = props
  const { onSelect, onAdd, onDelete, onViewed } = props
  const [open, setOpen] = useState(() => !viewed || comments.some((c) => c.id === focusComment))
  const [wasViewed, setWasViewed] = useState(viewed)
  if (viewed !== wasViewed) {
    setWasViewed(viewed)
    setOpen(!viewed)
  }
  const article = useRef<HTMLElement>(null)
  const instance = useRef<VirtualizedFileDiff<Thread> | null>(null)
  const pendingScroll = useRef<number | null>(null)
  const diff = useMemo(() => (file.binary ? null : (processFile(file.patch) ?? null)), [file.binary, file.patch])
  const index = useMemo(() => diff && indexLines(diff), [diff])
  const added = diff?.hunks.reduce((sum, h) => sum + h.additionLines, 0) ?? 0
  const removed = diff?.hunks.reduce((sum, h) => sum + h.deletionLines, 0) ?? 0

  const pick = useStableCallback((range: SelectedLineRange | null) => {
    onSelect(range && index && selectedLines(range, index))
  })

  // Lines far from the viewport are not rendered, so a linked comment is reached through Pierre's scroll.
  const focused = comments.find((c) => c.id === focusComment)
  const focusLine = focused && index ? scrollTarget(focused, index) : null
  useEffect(() => {
    if (focusLine === null) return
    if (instance.current) instance.current.scrollToLine(focusLine, 'center', () => {})
    else {
      pendingScroll.current = focusLine
      article.current?.scrollIntoView({ block: 'start' })
    }
  }, [focusLine])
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
      unsafeCSS: PRIMER_CSS,
      disableFileHeader: true,
      enableLineSelection: true,
      enableGutterUtility: true,
      onGutterUtilityClick: pick,
      onLineSelectionEnd: pick,
      onPostRender: rendered,
    }),
    [diffStyle, pick, rendered],
  )

  const annotations = useMemo(() => {
    const threads = new Map<string, DiffLineAnnotation<Thread>>()
    const at = ({ side, line }: Pick<Lines, 'side' | 'line'>) => {
      const key = `${side}:${line}`
      if (!threads.has(key)) {
        threads.set(key, { side: toAnnotationSide(side), lineNumber: line, metadata: { comments: [], composing: false } })
      }
      return threads.get(key)!.metadata
    }
    for (const comment of comments) at(comment).comments.push(comment)
    if (selection) at(selection).composing = true
    return [...threads.values()]
  }, [comments, selection])

  const selected = useMemo(() => selection && toSelectedLineRange(selection), [selection])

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
      </header>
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
              {metadata.comments.map((c) => (
                <CommentBox
                  key={c.id}
                  comment={c}
                  roundOf={roundOf}
                  focused={c.id === focusComment}
                  onDelete={onDelete}
                />
              ))}
              {metadata.composing && selection && (
                <Composer
                  range={lineRange(selection)}
                  initialBody={draft.current}
                  onBody={(body) => (draft.current = body)}
                  onSubmit={(body) => onAdd({ ...selection, path: file.path, body })}
                  onCancel={() => onSelect(null)}
                />
              )}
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
