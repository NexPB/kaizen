import type { FileTree as Model } from '@pierre/trees'
import { FileTree } from '@pierre/trees/react'
import { useLayoutEffect, useRef, useState, type MouseEvent } from 'react'

/**
 * The changed files as a tree beside the diffs. Clicking a file calls `onPick` with its path, also when it is
 * already selected; double-clicking one that still exists calls `onOpen`.
 */
type Props = {
  model: Model
  deleted: ReadonlySet<string>
  onPick: (path: string) => void
  onOpen: (path: string) => void
}

export function ChangedFilesTree({ model, deleted, onPick, onOpen }: Props) {
  return (
    <FileTree
      model={model}
      className="tree"
      aria-label="Changed files"
      onClick={(e) => {
        const path = filePath(e)
        if (path) onPick(path)
      }}
      onDoubleClick={(e) => {
        const path = filePath(e)
        if (path && !deleted.has(path)) onOpen(path)
      }}
    />
  )
}

/** The path of the file row under a mouse event, null when it hit a directory or no row. */
function filePath(e: MouseEvent): string | null {
  // Rows live in Pierre's shadow root; the composed path reaches them.
  const row = e.nativeEvent
    .composedPath()
    .find((node): node is HTMLElement => node instanceof HTMLElement && node.dataset.itemType === 'file')
  return row?.dataset.itemPath ?? null
}

const WIDTH_KEY = 'kaizen.treeWidth'
const MIN_WIDTH = 200
const MAX_WIDTH = 560
const STEP = 16

const clamp = (width: number) => Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(width)))

/** A handle on the file tree's right edge: drag it, or press the arrow keys, to set the tree's width, which persists. */
export function TreeResizer() {
  const [width, setWidth] = useState(() => clamp(Number(localStorage.getItem(WIDTH_KEY)) || 256))
  const drag = useRef<{ x: number; width: number } | null>(null)

  useLayoutEffect(() => {
    document.documentElement.style.setProperty('--files-tree-width', `${width}px`)
  }, [width])

  const save = (next: number) => {
    localStorage.setItem(WIDTH_KEY, String(clamp(next)))
    setWidth(clamp(next))
  }

  return (
    <div
      className="files-side-resize"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize file tree"
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={MAX_WIDTH}
      aria-valuenow={width}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') save(width - STEP)
        else if (e.key === 'ArrowRight') save(width + STEP)
      }}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = { x: e.clientX, width }
      }}
      onPointerMove={(e) => {
        if (drag.current) setWidth(clamp(drag.current.width + e.clientX - drag.current.x))
      }}
      onPointerUp={() => {
        drag.current = null
        save(width)
      }}
      onDoubleClick={() => save(256)}
    />
  )
}
