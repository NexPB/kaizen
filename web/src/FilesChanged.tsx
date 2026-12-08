import type { DiffLine, FileDiff, NewReviewComment, ReviewComment, Side } from '@kaizen/server/types'
import { ChevronDownIcon, ChevronRightIcon, PlusIcon } from '@primer/octicons-react'
import { Fragment, useState } from 'react'
import { CommentBox, Composer } from './Comment.tsx'

type Anchor = { path: string; side: Side; line: number }

function anchorOf(path: string, line: DiffLine): Anchor {
  return line.kind === 'del'
    ? { path, side: 'old', line: line.oldLine! }
    : { path, side: 'new', line: line.newLine! }
}

function anchorKey({ path, side, line }: Anchor): string {
  return `${path}:${side}:${line}`
}

const MARKERS = { add: '+', del: '-', context: ' ' } as const

type Props = {
  files: FileDiff[]
  comments: ReviewComment[]
  roundOf: (runId: number) => number
  onAdd: (comment: NewReviewComment) => Promise<void>
  onDelete: (id: number) => void
}

export function FilesChanged({ files, comments, roundOf, onAdd, onDelete }: Props) {
  const [composing, setComposing] = useState<string | null>(null)
  const byAnchor = Map.groupBy(comments, (c) => anchorKey(c))

  async function add(comment: NewReviewComment) {
    await onAdd(comment)
    setComposing(null)
  }

  return (
    <div>
      {files.map((file) => (
        <FileView
          key={file.path}
          file={file}
          byAnchor={byAnchor}
          composing={composing}
          roundOf={roundOf}
          onCompose={setComposing}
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
  composing: string | null
  roundOf: (runId: number) => number
  onCompose: (key: string | null) => void
  onAdd: (comment: NewReviewComment) => Promise<void>
  onDelete: (id: number) => void
}

function FileView({ file, byAnchor, composing, roundOf, onCompose, onAdd, onDelete }: FileViewProps) {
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
        <table className="diff">
          <tbody>
            {file.hunks.map((hunk) => (
              <Fragment key={hunk.header}>
                <tr className="hunk">
                  <td className="num" colSpan={2} />
                  <td className="code">{hunk.header}</td>
                </tr>
                {hunk.lines.map((line, i) => {
                  const anchor = anchorOf(file.path, line)
                  const key = anchorKey(anchor)
                  const thread = byAnchor.get(key) ?? []
                  const compose = () => onCompose(key)
                  return (
                    <Fragment key={i}>
                      <tr className={line.kind}>
                        <td className="num" onClick={compose}>{line.oldLine}</td>
                        <td className="num" onClick={compose}>{line.newLine}</td>
                        <td className="code">
                          <button className="add-line-comment" onClick={compose} aria-label={`Comment on line ${anchor.line}`}>
                            <PlusIcon size={16} />
                          </button>
                          <span className="marker">{MARKERS[line.kind]}</span>
                          {line.text}
                        </td>
                      </tr>
                      {(thread.length > 0 || composing === key) && (
                        <tr className="thread-row">
                          <td colSpan={3}>
                            <div className="thread">
                              {thread.map((c) => (
                                <CommentBox key={c.id} comment={c} roundOf={roundOf} onDelete={onDelete} />
                              ))}
                              {composing === key && (
                                <Composer onSubmit={(body) => onAdd({ ...anchor, body })} onCancel={() => onCompose(null)} />
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </Fragment>
            ))}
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
