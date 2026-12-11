import type { FileDiff as FileChange, FileGroup, Grouping } from '@kaizen/server/types'

export const OTHER_LABEL = 'Other changes'

/**
 * `grouping`'s groups narrowed to the paths of `files`; files it never saw join the trailing `OTHER_LABEL` group.
 * Groups left with no file are dropped.
 */
export function currentGroups(grouping: Grouping, files: FileChange[]): FileGroup[] {
  const present = new Set(files.map((f) => f.path))
  const groups = grouping.groups
    .map((g) => ({ ...g, paths: g.paths.filter((p) => present.has(p)) }))
    .filter((g) => g.paths.length > 0)
  const unseen = files.map((f) => f.path).filter((p) => !(p in grouping.digests))
  if (unseen.length === 0) return groups
  const last = groups.at(-1)
  if (last?.label === OTHER_LABEL && !last.summary) return [...groups.slice(0, -1), { ...last, paths: [...last.paths, ...unseen] }]
  return [...groups, { label: OTHER_LABEL, summary: '', paths: unseen }]
}

/** True when a file of `files` changed or appeared after the agent grouped the diff. */
export function groupedBeforeChanges(grouping: Grouping, files: FileChange[]): boolean {
  return files.some((f) => grouping.digests[f.path] !== f.digest)
}
