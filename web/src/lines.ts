import type { ReviewComment, Side } from '@kaizen/server/types'
import type { AnnotationSide, FileDiffMetadata, SelectedLineRange } from '@pierre/diffs'

/** The lines a comment is on; a whole-file comment has none. */
export type Lines = { side: Side; line: number; startSide: Side | null; startLine: number | null }

/** Names a multi-line comment's lines as GitHub does, such as `-4 to +6`; null for a single line or the whole file. */
export function lineRange({ side, line, startSide, startLine }: Pick<ReviewComment, keyof Lines>): string | null {
  if (line === null || startSide === null || startLine === null) return null
  const ref = (s: Side, n: number) => `${s === 'old' ? '-' : '+'}${n}`
  return `${ref(startSide, startLine)} to ${ref(side, line)}`
}

export function toAnnotationSide(side: Side): AnnotationSide {
  return side === 'old' ? 'deletions' : 'additions'
}

export type LineIndex = {
  /** The row of each `side:line` in the unified view. */
  rows: Map<string, number>
  /** The new line number of each unchanged line, by its old number. */
  unchanged: Map<number, number>
}

/** Indexes the rows of a diff, to order and anchor the ends of a line selection. */
export function indexLines(diff: FileDiffMetadata): LineIndex {
  const rows = new Map<string, number>()
  const unchanged = new Map<number, number>()
  let row = 0
  for (const hunk of diff.hunks) {
    let oldLine = hunk.deletionStart
    let newLine = hunk.additionStart
    for (const block of hunk.hunkContent) {
      if (block.type === 'context') {
        for (let i = 0; i < block.lines; i++, row++) {
          rows.set(`old:${oldLine}`, row)
          rows.set(`new:${newLine}`, row)
          unchanged.set(oldLine++, newLine++)
        }
      } else {
        for (let i = 0; i < block.deletions; i++) rows.set(`old:${oldLine++}`, row++)
        for (let i = 0; i < block.additions; i++) rows.set(`new:${newLine++}`, row++)
      }
    }
  }
  return { rows, unchanged }
}

/** The new line number to scroll to for a line: itself, or the new line nearest a removed one. */
export function scrollTarget({ side, line }: Pick<Lines, 'side' | 'line'>, { rows }: LineIndex): number {
  if (side === 'new') return line
  const row = rows.get(`old:${line}`) ?? 0
  let nearest = line
  let distance = Infinity
  for (const [key, r] of rows) {
    if (key.startsWith('new:') && Math.abs(r - row) < distance) {
      distance = Math.abs(r - row)
      nearest = Number(key.slice(4))
    }
  }
  return nearest
}

/**
 * The lines a selection covers, first line first. An unchanged line anchors to its new number,
 * even when it was picked on the old side of the split view.
 */
export function selectedLines(range: SelectedLineRange, { rows, unchanged }: LineIndex): Lines {
  const anchor = (side: AnnotationSide | undefined, line: number) => {
    const moved = side === 'deletions' ? unchanged.get(line) : line
    return moved === undefined ? { side: 'old' as const, line } : { side: 'new' as const, line: moved }
  }
  const rowOf = ({ side, line }: { side: Side; line: number }) => rows.get(`${side}:${line}`) ?? 0
  let first = anchor(range.side, range.start)
  let last = anchor(range.endSide ?? range.side, range.end)
  if (rowOf(first) > rowOf(last)) [first, last] = [last, first]
  const single = first.side === last.side && first.line === last.line
  return { ...last, startSide: single ? null : first.side, startLine: single ? null : first.line }
}

/** The selection Pierre draws for a comment's lines. */
export function toSelectedLineRange({ side, line, startSide, startLine }: Lines): SelectedLineRange {
  return {
    start: startLine ?? line,
    side: toAnnotationSide(startSide ?? side),
    end: line,
    endSide: toAnnotationSide(side),
  }
}
