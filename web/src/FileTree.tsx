import type { FileTree as Model } from '@pierre/trees'
import { FileTree } from '@pierre/trees/react'
import type { MouseEvent } from 'react'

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
