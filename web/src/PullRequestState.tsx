import type { PullRequest } from '@kaizen/server/types'
import {
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
} from '@primer/octicons-react'

type State = 'open' | 'draft' | 'merged' | 'closed'

function stateOf(pr: PullRequest): State {
  if (pr.state === 'MERGED') return 'merged'
  if (pr.state === 'CLOSED') return 'closed'
  return pr.isDraft ? 'draft' : 'open'
}

const icons = {
  open: { Icon: GitPullRequestIcon, className: 'icon-success', label: 'Open' },
  draft: { Icon: GitPullRequestDraftIcon, className: 'icon-muted', label: 'Draft' },
  merged: { Icon: GitMergeIcon, className: 'icon-done', label: 'Merged' },
  closed: { Icon: GitPullRequestClosedIcon, className: 'icon-danger', label: 'Closed' },
}

export function PullRequestStateIcon({ pr }: { pr: PullRequest }) {
  const { Icon, className, label } = icons[stateOf(pr)]
  return <Icon size={16} className={className} aria-label={label} />
}

export function PullRequestStateLabel({ pr }: { pr: PullRequest }) {
  const state = stateOf(pr)
  const { Icon, label } = icons[state]
  return (
    <span className={`state state-${state}`}>
      <Icon size={16} />
      {label}
    </span>
  )
}
