import type { DiffLine, FileDiff, Hunk, NewReviewComment, ReviewComment, Side } from '@kaizen/server/types'
import { ChevronDownIcon, ChevronRightIcon, PlusIcon } from '@primer/octicons-react'
import { Fragment, useEffect, useState, type MouseEvent } from 'react'
import { CommentBox, Composer } from './Comment.tsx'
import { lineRange } from './lines.ts'

type Anchor = { path: string; side: Side; line: number }

function anchorOf(path: string, line: DiffLine): Anchor {
  return line.kind === 'del'
    ? { path, side: 'old', line: line.oldLine! }
    : { path, side: 'new', line: line.newLine! }
}

function anchorKey({ path, side, line }: Anchor): string {
  return `${path}:${side}:${line}`
}

/** Lines `from` to `to` of one hunk, by index; `from` is where the selection started, so `to` can come before it. */
type Selection = { path: string; hunk: number; from: number; to: number }

function bounds({ from, to }: Selection): [number, number] {
  return [Math.min(from, to), Math.max(from, to)]
}

function commentOn(path: string, hunk: Hunk, selection: Selection, body: string): NewReviewComment {
  const [lo, hi] = bounds(selection)
  const end = anchorOf(path, hunk.lines[hi])
  const start = lo < hi ? anchorOf(path, hunk.lines[lo]) : null
  return { ...end, startSide: start?.side ?? null, startLine: start?.line ?? null, body }
}

const MARKERS = { add: '+', del: '-', context: ' ' } as const

/** `focusComment` is scrolled into view and highlighted. */
type Props = {
  files: FileDiff[]
  comments: ReviewComment[]
  roundOf: (runId: number) => number
  focusComment: number | null
  onAdd: (comment: NewReviewComment) => Promise<void>
  onDelete: (id: number) => void
}

export function FilesChanged({ files, comments, roundOf, focusComment, onAdd, onDelete }: Props) {
  const [selection, setSelection] = useState<Selection | null>(null)
  const [dragging, setDragging] = useState(false)
  const [draft, setDraft] = useState('')
  const byAnchor = Map.groupBy(comments, (c) => anchorKey(c))

  useEffect(() => {
    if (focusComment !== null) document.getElementById(`comment-${focusComment}`)?.scrollIntoView({ block: 'center' })
  }, [focusComment])

  useEffect(() => {
    if (!dragging) return
    const stop = () => setDragging(false)
    addEventListener('mouseup', stop)
    return () => removeEventListener('mouseup', stop)
  }, [dragging])

  function select(path: string, hunk: number, index: number, extend: boolean) {
    if (extend && selection?.path === path && selection.hunk === hunk) {
      setSelection({ ...selection, to: index })
    } else {
      setSelection({ path, hunk, from: index, to: index })
      setDraft('')
    }
  }

  function close() {
    setSelection(null)
    setDraft('')
  }

  async function add(comment: NewReviewComment) {
    await onAdd(comment)
    close()
  }

  return (
    <div>
      {files.map((file) => (
        <FileView
          key={file.path}
          file={file}
          byAnchor={byAnchor}
          selection={selection?.path === file.path ? selection : null}
          dragging={dragging}
          draft={draft}
          roundOf={roundOf}
          focusComment={focusComment}
          onSelect={(hunk, index, extend) => select(file.path, hunk, index, extend)}
          onDragStart={() => setDragging(true)}
          onDraft={setDraft}
          onClose={close}
          onAdd={add}
          onDelete={onDelete}
        />
      ))}
    </div>
  )
}

type FileViewProps = {
  file: FileDiff
  byAnchor: Map<string, ReviewComment[]>
  selection: Selection | null
  dragging: boolean
  draft: string
  roundOf: (runId: number) => number
  focusComment: number | null
  onSelect: (hunk: number, index: number, extend: boolean) => void
  onDragStart: () => void
  onDraft: (body: string) => void
  onClose: () => void
  onAdd: (comment: NewReviewComment) => Promise<void>
  onDelete: (id: number) => void
}

function FileView(props: FileViewProps) {
  const { file, byAnchor, selection, dragging, draft, roundOf, focusComment } = props
  const { onSelect, onDragStart, onDraft, onClose, onAdd, onDelete } = props
  const [open, setOpen] = useState(true)
  const lines = file.hunks.flatMap((h) => h.lines)
  const added = lines.filter((l) => l.kind === 'add').length
  const removed = lines.filter((l) => l.kind === 'del').length

  return (
    <article className={`file ${open ? '' : 'file-collapsed'}`}>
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
      {open && !file.binary && file.hunks.length === 0 && <p className="file-note">File renamed without changes.</p>}
      {open && file.hunks.length > 0 && (
        <div className="diff-scroll">
        <table className={`diff ${dragging ? 'diff-selecting' : ''}`}>
          <tbody>
            {file.hunks.map((hunk, h) => {
              const picked = selection?.hunk === h ? selection : null
              const [lo, hi] = picked ? bounds(picked) : [-1, -1]
              return (
                <Fragment key={hunk.header}>
                  <tr className="hunk">
                    <td className="num" colSpan={2} />
                    <td className="code">{hunk.header}</td>
                  </tr>
                  {hunk.lines.map((line, i) => {
                    const anchor = anchorOf(file.path, line)
                    const thread = byAnchor.get(anchorKey(anchor)) ?? []
                    const composing = picked && !dragging && i === hi
                    // Selecting starts on mouse down so a drag can extend it; preventDefault stops it selecting text.
                    const press = (event: MouseEvent) => {
                      if (event.button !== 0) return
                      event.preventDefault()
                      onSelect(h, i, event.shiftKey)
                      if (!event.shiftKey) onDragStart()
                    }
                    return (
                      <Fragment key={i}>
                        <tr
                          className={`${line.kind} ${i >= lo && i <= hi ? 'selected' : ''}`}
                          onMouseEnter={dragging && picked ? () => onSelect(h, i, true) : undefined}
                        >
                          <td className="num" onMouseDown={press}>{line.oldLine}</td>
                          <td className="num" onMouseDown={press}>{line.newLine}</td>
                          <td className="code">
                            <button
                              className="add-line-comment"
                              onMouseDown={press}
                              onClick={(event) => event.detail === 0 && onSelect(h, i, event.shiftKey)}
                              aria-label={`Comment on line ${anchor.line}`}
                              title="Drag or shift-click to comment on several lines"
                            >
                              <PlusIcon size={16} />
                            </button>
                            <span className="marker">{MARKERS[line.kind]}</span>
                            {line.text}
                          </td>
                        </tr>
                        {(thread.length > 0 || composing) && (
                          <tr className="thread-row">
                            <td colSpan={3}>
                              <div className="thread">
                                {thread.map((c) => (
                                  <CommentBox
                                    key={c.id}
                                    comment={c}
                                    roundOf={roundOf}
                                    focused={c.id === focusComment}
                                    onDelete={onDelete}
                                  />
                                ))}
                                {composing && (
                                  <Composer
                                    range={lineRange(commentOn(file.path, hunk, picked, ''))}
                                    body={draft}
                                    onBody={onDraft}
                                    onSubmit={(body) => onAdd(commentOn(file.path, hunk, picked, body))}
                                    onCancel={onClose}
                                  />
                                )}
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })}
                </Fragment>
              )
            })}
          </tbody>
        </table>
        </div>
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
