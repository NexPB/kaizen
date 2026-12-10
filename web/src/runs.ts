import type { AgentRun } from '@kaizen/server/types'

export function hasCommits(run: AgentRun): boolean {
  return !!run.startSha && !!run.endSha && run.startSha !== run.endSha
}

/** The one round whose commits can be pushed or discarded now; `runs` is newest first. */
export function tipRunId(runs: AgentRun[]): number | undefined {
  // Rounds stack on one branch, so only the latest unreviewed round's commits are the worktree's HEAD.
  return runs.find((r) => r.status !== 'running' && r.outcome === null && hasCommits(r))?.id
}
