import type { PullRequest } from '@kaizen/server/types'
import {
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
} from '@primer/octicons-react'

type State = 'open' | 'draft' | 'merged' | 'closed'

type HasState = Pick<PullRequest, 'state' | 'isDraft'>

export function stateOf(pr: HasState): State {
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

export function PullRequestStateIcon({ pr }: { pr: HasState }) {
  const { Icon, className, label } = icons[stateOf(pr)]
  return <Icon size={16} className={className} aria-label={label} />
}

export function PullRequestStateLabel({ pr }: { pr: HasState }) {
  const state = stateOf(pr)
  const { Icon, label } = icons[state]
  return (
    <span className={`state state-${state}`}>
      <Icon size={16} />
      {label}
    </span>
  )
}
