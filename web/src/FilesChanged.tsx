import type { FileDiff as FileChange, NewReviewComment, ReviewComment } from '@kaizen/server/types'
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
import { ChevronDownIcon, ChevronRightIcon } from '@primer/octicons-react'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { CommentBox, Composer } from './Comment.tsx'
import {
  indexLines,
  lineRange,
  scrollTarget,
  selectedLines,
  toAnnotationSide,
  toSelectedLineRange,
  type Lines,
} from './lines.ts'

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

/** The lines picked in one file, where the comment composer opens. */
type Selection = Lines & { path: string }

/** `focusComment` is scrolled into view and highlighted. */
type Props = {
  files: FileChange[]
  comments: ReviewComment[]
  roundOf: (runId: number) => number
  focusComment: number | null
  onAdd: (comment: NewReviewComment) => Promise<void>
  onDelete: (id: number) => void
}

export function FilesChanged({ files, comments, roundOf, focusComment, onAdd, onDelete }: Props) {
  const [selection, setSelection] = useState<Selection | null>(null)
  // Held outside state so typing re-renders only the composer.
  const draft = useRef('')
  const [diffStyle, setDiffStyle] = useDiffStyle()
  const byPath = useMemo(() => Map.groupBy(comments, (c) => c.path), [comments])
  const highlighterReady = useHighlighter(files)

  function select(path: string, lines: Lines | null) {
    setSelection(lines && { ...lines, path })
    draft.current = ''
  }

  async function add(comment: NewReviewComment) {
    await onAdd(comment)
    setSelection(null)
    draft.current = ''
  }

  return (
    <WindowVirtualizer>
      <div className="files-toolbar">
        <div className="segmented" role="group" aria-label="Diff view">
          {(['unified', 'split'] as const).map((style) => (
            <button key={style} className="segmented-item" aria-pressed={diffStyle === style} onClick={() => setDiffStyle(style)}>
              {style === 'unified' ? 'Unified' : 'Split'}
            </button>
          ))}
        </div>
      </div>
      {highlighterReady && files.map((file) => (
        <FileView
          key={file.path}
          file={file}
          diffStyle={diffStyle}
          comments={byPath.get(file.path) ?? NO_COMMENTS}
          selection={selection?.path === file.path ? selection : null}
          draft={draft}
          roundOf={roundOf}
          focusComment={focusComment}
          onSelect={(lines) => select(file.path, lines)}
          onAdd={add}
          onDelete={onDelete}
        />
      ))}
    </WindowVirtualizer>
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
  onSelect: (lines: Lines | null) => void
  onAdd: (comment: NewReviewComment) => Promise<void>
  onDelete: (id: number) => void
}

function FileView(props: FileViewProps) {
  const { file, diffStyle, comments, selection, draft, roundOf, focusComment } = props
  const { onSelect, onAdd, onDelete } = props
  const [open, setOpen] = useState(true)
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
    <article ref={article} className={`file ${open ? '' : 'file-collapsed'}`}>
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
