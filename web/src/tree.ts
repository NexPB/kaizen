import type { FileDiff as FileChange } from '@kaizen/server/types'
import { prepareFileTreeInput, type FileTree, type FileTreePreparedInput, type GitStatusEntry } from '@pierre/trees'
import { useFileTree } from '@pierre/trees/react'
import { useCallback, useEffect, useMemo, useRef } from 'react'

// Pierre tints a changed file's name and icon with its git status; GitHub colours only the status.
const NEUTRAL_NAMES = `
  :host [data-item-git-status] > [data-item-section='content'] { color: var(--trees-fg); }
  :host [data-item-git-status] > [data-item-section='icon'] > :not([data-icon-name='file-tree-icon-chevron']) {
    color: var(--trees-fg-muted);
  }
`

/** The files' paths, sorted in the order the tree lists them: directories first, then natural name order. */
export function usePreparedPaths(files: FileChange[]): FileTreePreparedInput {
  return useMemo(() => prepareFileTreeInput(files.map((f) => f.path), { flattenEmptyDirectories: true }), [files])
}

/**
 * The tree model for `files`, reset whenever `prepared` changes, and `reveal`, which selects one file and scrolls
 * its row into view. `onPick` gets the path of a file the reviewer selects, never of a directory nor of a file
 * `reveal` selects; it is read once, so it must be stable.
 */
export function useChangedFilesTree(
  files: FileChange[],
  prepared: FileTreePreparedInput,
  onPick: (path: string) => void,
): { model: FileTree; reveal: (path: string) => void } {
  // Pierre reports every selection change, its own and the reviewer's, synchronously.
  const revealing = useRef(false)
  const { model } = useFileTree({
    preparedInput: prepared,
    flattenEmptyDirectories: true,
    initialExpansion: 'open',
    icons: 'minimal',
    gitStatus: gitStatus(files),
    search: true,
    searchBlurBehavior: 'keep',
    fileTreeSearchMode: 'hide-non-matches',
    labels: { searchPlaceholder: 'Filter files…', searchAriaLabel: 'Filter files' },
    unsafeCSS: NEUTRAL_NAMES,
    onSelectionChange: (paths) => {
      const path = paths.at(-1)
      // Directory paths end in a slash.
      if (path && !path.endsWith('/') && !revealing.current) onPick(path)
    },
  })
  const loaded = useRef(prepared)
  useEffect(() => {
    if (loaded.current === prepared) return
    loaded.current = prepared
    model.resetPaths({ preparedInput: prepared })
    model.setGitStatus(gitStatus(files))
  }, [model, prepared, files])

  const reveal = useCallback(
    (path: string) => {
      const selected = model.getSelectedPaths()
      if (selected.length === 1 && selected[0] === path) return
      revealing.current = true
      for (const other of selected) model.getItem(other)?.deselect()
      model.getItem(path)?.select()
      revealing.current = false
      model.scrollToPath(path, { focus: false, offset: 'nearest' })
    },
    [model],
  )
  return { model, reveal }
}

function gitStatus(files: FileChange[]): GitStatusEntry[] {
  return files.map((f) => ({ path: f.path, status: f.status }))
}
