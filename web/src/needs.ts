import type { Dashboard, GitHubPullRequest, KaizenWaiting, Slice, SliceStatus, UnseenDiscussion, UnsentComments, WaitingRound } from '@kaizen/server/types'
import {
  CodeReviewIcon,
  CommentDiscussionIcon,
  CommentIcon,
  EyeIcon,
  GitMergeIcon,
  IterationsIcon,
  XCircleIcon,
  type Icon,
} from '@primer/octicons-react'
import { timeAgo } from './time.ts'

export type Bucket = 'round' | 'failed' | 'discussion' | 'unsent' | 'review' | 'feedback' | 'checks' | 'merge'

export const buckets: { key: Bucket; title: string; Icon: Icon; className: string }[] = [
  { key: 'round', title: 'Rounds to review', Icon: IterationsIcon, className: 'icon-accent' },
  { key: 'failed', title: 'Rounds that failed', Icon: XCircleIcon, className: 'icon-danger' },
  { key: 'discussion', title: 'Code reviews to read', Icon: CodeReviewIcon, className: 'icon-accent' },
  { key: 'unsent', title: 'Comments to send', Icon: CommentIcon, className: 'icon-attention' },
  { key: 'review', title: 'Reviews requested', Icon: EyeIcon, className: 'icon-attention' },
  { key: 'feedback', title: 'Feedback on your pull requests', Icon: CommentDiscussionIcon, className: 'icon-attention' },
  { key: 'checks', title: 'Failing checks', Icon: XCircleIcon, className: 'icon-danger' },
  { key: 'merge', title: 'Ready to merge', Icon: GitMergeIcon, className: 'icon-success' },
]

const SLICE_REASONS: Partial<Record<SliceStatus, string>> = {
  asking: 'The agent asks for your answer',
  ready: 'Ready for your review',
  failed: 'Stopped before it was ready',
  terminal: 'With you in a terminal',
}

export function sliceReason(slice: Slice): string {
  return `${SLICE_REASONS[slice.status] ?? slice.status} · ${timeAgo(slice.updatedAt)}`
}

export type Need = {
  bucket: Bucket
  url: string
  href: string
  title: string
  owner: string
  repo: string
  number: number
  state: string
  isDraft: boolean
  reasons: string[]
}

function openHref(pr: GitHubPullRequest, view = ''): string {
  return pr.kaizenId === null ? `#/open?url=${encodeURIComponent(pr.url)}` : `#/prs/${pr.kaizenId}${view}`
}

function fromRound(w: WaitingRound): Need {
  const ended = w.status === 'failed' ? `failed ${timeAgo(w.finishedAt)}` : `finished ${timeAgo(w.finishedAt)}`
  const firstLine = w.error?.split('\n')[0] ?? ''
  return {
    ...w.pr,
    bucket: w.hasCommits ? 'round' : 'failed',
    href: w.hasCommits ? `#/prs/${w.pr.id}/files/${w.runId}` : `#/prs/${w.pr.id}`,
    reasons: w.hasCommits
      ? [`Round ${ended}`, 'commits to push or discard']
      : [`Round ${ended}`, firstLine.length > 120 ? `${firstLine.slice(0, 120)}…` : firstLine],
  }
}

function fromDiscussion(d: UnseenDiscussion): Need {
  return { ...d.pr, bucket: 'discussion', href: `#/prs/${d.pr.id}/discussion`, reasons: [`Replied ${timeAgo(d.repliedAt)}`] }
}

function fromUnsent(u: UnsentComments): Need {
  return {
    ...u.pr,
    bucket: 'unsent',
    href: `#/prs/${u.pr.id}`,
    reasons: [`${u.count} ${u.count === 1 ? 'comment' : 'comments'} not sent`, `last added ${timeAgo(u.lastAt)}`],
  }
}

function fromCreated(pr: GitHubPullRequest): Need | null {
  const threads = pr.threadsAwaitingYou
  const reasons = [
    pr.reviewDecision === 'CHANGES_REQUESTED' && 'Changes requested',
    threads > 0 && `${threads} ${threads === 1 ? 'thread awaits' : 'threads await'} your reply`,
    pr.checks === 'FAILURE' && 'Checks failing',
  ].filter((r) => r !== false)
  const bucket: Bucket | null =
    pr.reviewDecision === 'CHANGES_REQUESTED' || threads > 0
      ? 'feedback'
      : pr.checks === 'FAILURE'
        ? 'checks'
        : pr.reviewDecision === 'APPROVED' && pr.checks !== 'PENDING'
          ? 'merge'
          : null
  if (bucket === null) return null
  return {
    ...pr,
    bucket,
    href: openHref(pr, threads > 0 ? '/reviews' : ''),
    reasons: bucket === 'merge' ? [pr.checks === 'SUCCESS' ? 'Approved, checks pass' : 'Approved'] : reasons,
  }
}

function fromReviewRequest(pr: GitHubPullRequest): Need {
  return {
    ...pr,
    bucket: 'review',
    href: openHref(pr),
    reasons: [
      `by ${pr.author}`,
      `+${pr.additions} −${pr.deletions}`,
      pr.requestedAt ? `asked ${timeAgo(pr.requestedAt)}` : `updated ${timeAgo(pr.updatedAt)}`,
    ],
  }
}

const byLeastRecent = (a: GitHubPullRequest, b: GitHubPullRequest) => a.updatedAt.localeCompare(b.updatedAt)

// Fresh requests first: a request left for weeks would otherwise sit above the one made today.
const byLastAsked = (a: GitHubPullRequest, b: GitHubPullRequest) =>
  (b.requestedAt ?? b.updatedAt).localeCompare(a.requestedAt ?? a.updatedAt)

/**
 * What waits for the reviewer, one entry per PR in its first bucket, and how many of the reviewer's own open PRs
 * wait on someone else. Drafts on GitHub wait on their author, so only their Kaizen rounds count.
 */
export function needsYou(dashboard: Dashboard | null, kaizen: KaizenWaiting): { needs: Need[]; waiting: number } {
  const created = dashboard?.created.prs.filter((pr) => !pr.isDraft).sort(byLeastRecent) ?? []
  const all = [
    ...kaizen.rounds.map(fromRound),
    ...kaizen.discussions.map(fromDiscussion),
    ...kaizen.unsent.map(fromUnsent),
    ...(dashboard?.reviewRequested.prs.toSorted(byLastAsked).map(fromReviewRequest) ?? []),
    ...created.map(fromCreated).filter((n) => n !== null),
  ]
  const order = buckets.map((b) => b.key)
  const seen = new Set<string>()
  const needs: Need[] = []
  // A stable sort keeps each bucket in the order its source gave.
  for (const need of all.sort((a, b) => order.indexOf(a.bucket) - order.indexOf(b.bucket))) {
    if (!seen.has(need.url)) needs.push(need)
    seen.add(need.url)
  }
  return { needs, waiting: created.filter((pr) => !seen.has(pr.url)).length }
}
