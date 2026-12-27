import type {
  AgentRun,
  AgentRunDetail,
  Approval,
  ApprovalAsked,
  CommentReply,
  CommitDetail,
  FileDiff,
  GitHubThread,
  GroupingState,
  NewReviewComment,
  PullRequestDetail,
  Repo,
  ReviewComment,
  Triage,
  ViewedChange,
} from '@kaizen/server/types'
import {
  AlertIcon,
  ArchiveIcon,
  CodeReviewIcon,
  CommentDiscussionIcon,
  FileDiffIcon,
  GitCommitIcon,
  HubotIcon,
  IterationsIcon,
  TrashIcon,
  UndoIcon,
} from '@primer/octicons-react'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ActionMenu } from './ActionMenu.tsx'
import { Description } from './Description.tsx'
import { api } from './api.ts'
import { Checks } from './Checks.tsx'
import type { Crumb } from './App.tsx'
import type { GitHubReply } from './Comment.tsx'
import { Discussion } from './Discussion.tsx'
import { FilesChanged } from './FilesChanged.tsx'
import { useTestCheck } from './TestCheck.tsx'
import type { Finding } from './findings.ts'
import { PullRequestStateLabel } from './PullRequestState.tsx'
import { Reviews } from './Reviews.tsx'
import { GitHubReplies } from './GitHubReplies.tsx'
import { askToNotify, notify } from './notify.ts'
import { OutcomeLabel, RoundReview, Rounds, type Review } from './Rounds.tsx'
import { tipRunId } from './runs.ts'
import { Text } from './Text.tsx'
import { toast } from './toast.ts'

export type Tab = 'rounds' | 'files' | 'reviews' | 'discussion'

/**
 * `roundRunId` scopes Files changed to the diff of that run's round, `commitSha` to the diff of that round commit.
 * Files changed scrolls to `focusComment` or the GitHub thread `focusThread`, Rounds to the round of run `focusRound`.
 */
type Props = {
  id: number
  tab: Tab
  roundRunId: number | null
  commitSha: string | null
  focusComment: number | null
  focusThread: string | null
  focusRound: number | null
  onCrumbs: (crumbs: Crumb[]) => void
}

export function PullRequestView(props: Props) {
  const { id, tab, roundRunId, commitSha, focusComment, focusThread, focusRound, onCrumbs } = props
  const [detail, setDetail] = useState<PullRequestDetail | null>(null)
  const [comments, setComments] = useState<ReviewComment[]>([])
  const [repo, setRepo] = useState<Repo | null>(null)
  const [runs, setRuns] = useState<AgentRun[]>([])
  const [viewed, setViewed] = useState<ViewedChange[]>([])
  const [triage, setTriage] = useState<Triage | null>(null)
  const [grouping, setGrouping] = useState<GroupingState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [uncommitted, setUncommitted] = useState<string[]>([])
  const [githubThreads, setGitHubThreads] = useState<GitHubThread[] | null>(null)
  const [asked, setAsked] = useState<ApprovalAsked[]>([])
  const [checking, setChecking] = useState(false)
  // Marks the tab title when a round or a review ends while the window is in the background.
  const [ended, setEnded] = useState<'✓' | '✗' | null>(null)
  const knownRuns = useRef<AgentRun[]>([])
  const prName = useRef('')
  const loadWorktree = useCallback(() => {
    api.getWorktree(id).then((w) => setUncommitted(w.uncommitted))
  }, [id])

  const onEnded = useCallback(
    (what: string, ok: boolean) => {
      if (!document.hasFocus()) setEnded(ok ? '✓' : '✗')
      notify(`${what} ${ok ? 'finished' : 'failed'}`, prName.current, `#/prs/${id}`)
    },
    [id],
  )
  const onReviewEnded = useCallback((ok: boolean) => onEnded('Code review', ok), [onEnded])
  const onTestCheckEnded = useCallback((ok: boolean) => onEnded('Test check', ok), [onEnded])
  const onChecksEnded = useCallback((ok: boolean) => onEnded('Checks', ok), [onEnded])
  const testCheck = useTestCheck(id, detail?.testCheck ?? null, onTestCheckEnded)

  const applyRuns = useCallback(
    (next: AgentRun[]) => {
      for (const before of knownRuns.current.filter((r) => r.status === 'running')) {
        const after = next.find((r) => r.id === before.id)
        if (after && after.status !== 'running') {
          onEnded(`Round ${next.length - next.indexOf(after)}`, after.status === 'succeeded')
        }
      }
      knownRuns.current = next
      setRuns(next)
    },
    [onEnded],
  )

  useEffect(() => {
    const clear = () => setEnded(null)
    addEventListener('focus', clear)
    return () => removeEventListener('focus', clear)
  }, [])

  useEffect(() => {
    let current = true
    const showPullRequest = (d: PullRequestDetail) => {
      setDetail(d)
      setTriage(d.triage)
      setGrouping(d.grouping)
      onCrumbs([{ label: `${d.pr.owner}/${d.pr.repo}` }, { label: `#${d.pr.number}`, href: `#/prs/${id}` }])
      prName.current = `${d.pr.owner}/${d.pr.repo}#${d.pr.number} ${d.pr.title}`
    }
    setDetail(null)
    setError(null)
    setAsked([])
    api.getPullRequest(id).then(
      (d) => {
        if (!current) return
        showPullRequest(d)
        setComments(d.comments)
        setRepo(d.repo)
        knownRuns.current = d.runs
        setRuns(d.runs)
        setViewed(d.viewed)
        if (d.runs.length === 0 && location.hash === `#/prs/${id}`) location.replace(`#/prs/${id}/files`)
        if (d.cached) {
          api.refreshPullRequest(id).then(
            (fresh) => current && showPullRequest(fresh),
            (e: Error) =>
              current && toast(`GitHub did not answer, so this is the pull request as Kaizen last fetched it. ${e.message}`, 'attention'),
          )
        }
      },
      (e: Error) => current && setError(e.message),
    )
    loadWorktree()
    setGitHubThreads(null)
    api.getGitHubThreads(id).then(
      (threads) => current && setGitHubThreads(threads),
      (e: Error) => current && toastThreadsError(e),
    )
    return () => {
      current = false
    }
  }, [id, onCrumbs, loadWorktree])

  const triageRunning = triage?.running ?? false
  useEffect(() => {
    if (!triageRunning) return
    let current = true
    let timer: ReturnType<typeof setTimeout>
    const poll = () =>
      api.getTriage(id).then((t) => {
        if (!current) return
        if (t.triage.running) timer = setTimeout(poll, 2000)
        else {
          setTriage(t.triage)
          setViewed(t.viewed)
        }
      })
    timer = setTimeout(poll, 2000)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [id, triageRunning])

  const groupingRunning = grouping?.running ?? false
  useEffect(() => {
    if (!groupingRunning) return
    let current = true
    let timer: ReturnType<typeof setTimeout>
    const poll = () =>
      api.getGrouping(id).then((g) => {
        if (!current) return
        if (g.running) timer = setTimeout(poll, 2000)
        else setGrouping(g)
      })
    timer = setTimeout(poll, 2000)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [id, groupingRunning])

  const group = useCallback(() => {
    api.startGrouping(id).then(setGrouping, (e: Error) => toast(e.message))
  }, [id])

  const refresh = useCallback(() => {
    api.listRuns(id).then(applyRuns)
    api.listComments(id).then(setComments)
    loadWorktree()
  }, [id, loadWorktree, applyRuns])

  const reload = useCallback(() => {
    api.refreshPullRequest(id).then((d) => {
      setDetail(d)
      setComments(d.comments)
      applyRuns(d.runs)
      setViewed(d.viewed)
      setTriage(d.triage)
      setGrouping(d.grouping)
    })
    loadWorktree()
  }, [id, loadWorktree, applyRuns])

  const runningIndex = runs.findIndex((r) => r.status === 'running')
  // The Rounds tab polls its running round itself; the other tabs need this to see the round end.
  useEffect(() => {
    if (runningIndex === -1) return
    let current = true
    let timer: ReturnType<typeof setTimeout>
    const poll = () =>
      api.listRuns(id).then((next) => {
        if (!current) return
        if (next.some((r) => r.status === 'running')) timer = setTimeout(poll, 3000)
        else refresh()
      })
    timer = setTimeout(poll, 3000)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [id, runningIndex, refresh])

  const title = detail && `${detail.pr.title} · #${detail.pr.number} · Kaizen`
  const titleMark = runningIndex !== -1 ? `● Round ${runs.length - runningIndex} · ` : ended ? `${ended} ` : ''
  useEffect(() => {
    if (title) document.title = titleMark + title
  }, [title, titleMark])

  const reloadThreads = useCallback(() => {
    api.getGitHubThreads(id).then(setGitHubThreads, toastThreadsError)
  }, [id])

  const unresolvedThreads = useMemo(
    () => new Set((githubThreads ?? []).filter((t) => !t.resolved).map((t) => t.id)),
    [githubThreads],
  )

  if (error) {
    return (
      <p className="flash flash-danger">
        <AlertIcon size={16} />
        <span className="flash-message">{error}</span>
      </p>
    )
  }
  if (!detail) return <PullRequestSkeleton />

  const { pr, files } = detail
  const pushTarget = pr.isCrossRepository && pr.headRepo ? `${pr.headRepo.split('/')[0]}:${pr.headRef}` : pr.headRef
  const pending = comments.filter((c) => c.runId === null).length
  // The next round shows once it holds a comment; before the first round it shows empty, to explain how to start.
  const showPending = runs.length === 0 || pending > 0
  const running = runs.some((r) => r.status === 'running')
  const ascendingIds = runs.map((r) => r.id).reverse()
  const roundOf = (runId: number) => ascendingIds.indexOf(runId) + 1

  async function send() {
    askToNotify()
    setChecking(true)
    try {
      const needs = await api.roundApprovals(id).finally(() => setChecking(false))
      setAsked(needs)
      if (needs.length > 0) {
        location.hash = `#/prs/${id}`
        return
      }
      await api.startRun(id)
      refresh()
      location.hash = `#/prs/${id}`
    } catch (e) {
      toast((e as Error).message)
    }
  }

  function decided(approval: Approval) {
    const next = asked.map((a) => (a.approval.id === approval.id ? { ...a, approval } : a))
    setAsked(next)
    if (approval.status === 'approved' && next.every((a) => a.approval.status === 'approved')) send()
  }

  const openInEditor = (path: string, line?: number) => api.openInEditor(id, path, line)

  async function saveTestCommand(command: string | null) {
    if (!repo) return
    setRepo(await api.setTestCommand(repo.owner, repo.repo, command))
    await testCheck.reload()
  }

  async function toggleArchived() {
    try {
      const saved = await api.setArchived(id, !pr.archivedAt)
      setDetail((d) => d && { ...d, pr: saved })
    } catch (e) {
      toast((e as Error).message)
    }
  }

  async function addComment(comment: NewReviewComment) {
    const saved = await api.addComment(id, comment)
    setComments((cs) => [...cs, saved])
  }

  async function addThreadComment(thread: GitHubThread, body: string) {
    const { path, side, line, startSide, startLine, id: githubThreadId } = thread
    const comment = { path, side, line, startSide, startLine, body, githubThreadId }
    // The lines of an outdated thread are on the commit it was left on; the others' are on the head.
    const saved = await api.addComment(id, comment, thread.outdated ? (thread.commitSha ?? undefined) : undefined)
    setComments((cs) => [...cs, saved])
  }

  async function addFindingComment(finding: Finding, headSha: string, body: string) {
    const { path, startLine, line } = finding
    const comment = { path, side: 'new' as const, line, startSide: startLine === null ? null : ('new' as const), startLine, body }
    const saved = await api.addComment(id, comment, headSha)
    setComments((cs) => [...cs, saved])
  }

  async function followUp(original: ReviewComment, body: string) {
    const { path, side, line, startSide, startLine, githubThreadId, baseSha, commitSha } = original
    const comment = { path, side, line, startSide, startLine, body, githubThreadId }
    const round = runs.find((r) => r.startSha === baseSha && r.endSha === commitSha)
    const saved =
      baseSha === null
        ? await api.addComment(id, comment, commitSha)
        : round
          ? await api.addRunComment(round.id, comment)
          : await api.addCommitComment(id, commitSha, comment)
    setComments((cs) => [...cs, saved])
  }

  function repliedOnGitHub(reply: CommentReply) {
    setComments((cs) => cs.map((c) => (c.id === reply.commentId ? { ...c, reply } : c)))
    reloadThreads()
  }

  function githubReplyOf(comment: ReviewComment): GitHubReply | undefined {
    const { reply } = comment
    const run = runs.find((r) => r.id === comment.runId)
    if (!reply || !run || run.outcome === 'discarded') return undefined
    return {
      blocker:
        reply.action === 'changed' && run.outcome !== 'pushed'
          ? 'Push the round first, so the reviewer on GitHub can see its commits'
          : undefined,
      onPost: async (body) => repliedOnGitHub(await api.replyOnGitHub(run.id, comment.id, body)),
    }
  }

  async function addRoundComment(runId: number, comment: NewReviewComment) {
    const saved = await api.addRunComment(runId, comment)
    setComments((cs) => [...cs, saved])
  }

  async function addCommitComment(sha: string, comment: NewReviewComment) {
    const saved = await api.addCommitComment(id, sha, comment)
    setComments((cs) => [...cs, saved])
  }

  async function markViewed(file: ViewedChange, next: boolean) {
    const others = (vs: ViewedChange[]) => vs.filter((v) => v.digest !== file.digest)
    setViewed((vs) => (next ? [...others(vs), file] : others(vs)))
    try {
      await api.setViewed(id, file, next)
    } catch {
      setViewed((vs) => (next ? others(vs) : [...others(vs), file]))
    }
  }

  async function editComment(commentId: number, body: string) {
    const saved = await api.editComment(commentId, body)
    setComments((cs) => cs.map((c) => (c.id === commentId ? saved : c)))
  }

  async function deleteComment(commentId: number) {
    await api.deleteComment(commentId)
    setComments((cs) => cs.filter((c) => c.id !== commentId))
  }

  const dirty = !running && uncommitted.length > 0
  const runBlocker = !repo
    ? 'Set a local clone first'
    : checking
      ? 'Kaizen is checking what the round needs you to approve'
      : running
        ? 'An agent is already working on this pull request'
        : dirty
          ? "Discard the worktree's uncommitted changes first"
          : undefined
  const sendBlocker = runBlocker ?? (pending === 0 ? 'Add comments in Files changed first' : undefined)

  return (
    <section>
      <header className="pr-header">
        <h1 className="pr-title">
          {pr.title}{' '}
          <a className="pr-number" href={pr.url} target="_blank" rel="noreferrer" title="Open on GitHub">
            #{pr.number}
          </a>
        </h1>
        <div className="pr-meta">
          <PullRequestStateLabel pr={pr} />
          {pr.archivedAt && (
            <span className="label">
              <ArchiveIcon size={12} />
              Archived
            </span>
          )}
          <span className="pr-meta-author">
            <strong>{pr.author}</strong> wants to merge into <span className="ref">{pr.baseRef}</span> from{' '}
            <span className="ref">{pr.headRef}</span>
          </span>
          {detail.slice && <a href={`#/slices/${detail.slice.id}`} title="Reply to the agent that made this pull request">Slice {detail.slice.number}</a>}
          <Description markdown={detail.description} />
          <ActionMenu
            label="Pull request actions"
            className="pr-menu"
            items={[
              pr.archivedAt
                ? { label: 'Unarchive', icon: <UndoIcon size={16} />, onSelect: toggleArchived }
                : { label: 'Archive', icon: <ArchiveIcon size={16} />, onSelect: toggleArchived },
            ]}
          />
        </div>
      </header>

      {!repo && <RepoSetup owner={pr.owner} repo={pr.repo} onSaved={setRepo} />}
      {dirty && <UncommittedChanges prId={id} paths={uncommitted} onDiscarded={setUncommitted} />}

      <nav className="tabs" aria-label="Pull request">
        <a className="tab" href={`#/prs/${id}`} aria-current={tab === 'rounds' ? 'page' : undefined}>
          <IterationsIcon size={16} /> Rounds{' '}
          <span className="counter">{runs.length + (showPending ? 1 : 0)}</span>
        </a>
        <a className="tab" href={`#/prs/${id}/files`} aria-current={tab === 'files' ? 'page' : undefined}>
          <FileDiffIcon size={16} /> Files changed <span className="counter">{files.length}</span>
        </a>
        <a className="tab" href={`#/prs/${id}/reviews`} aria-current={tab === 'reviews' ? 'page' : undefined}>
          <CommentDiscussionIcon size={16} /> Reviews
          {githubThreads && <span className="counter">{githubThreads.filter((t) => !t.resolved).length}</span>}
        </a>
        <a className="tab" href={`#/prs/${id}/discussion`} aria-current={tab === 'discussion' ? 'page' : undefined}>
          <CodeReviewIcon size={16} /> Discussion
        </a>
        <div className="tabs-actions">
          <button
            className="btn btn-primary"
            disabled={running || checking}
            aria-disabled={!!sendBlocker}
            title={sendBlocker}
            onClick={() => (sendBlocker ? toast(sendBlocker, 'attention') : send())}
          >
            <HubotIcon size={16} />
            {running ? 'Agent working…' : checking ? 'Checking approvals…' : pending > 0 ? `Send ${pending} pending to agent` : 'Send to agent'}
          </button>
        </div>
      </nav>

      {tab === 'rounds' && (
        <Checks key={`${id}-${pr.headSha}`} prId={id} blocker={repo ? undefined : 'Set a local clone first'} onEnded={onChecksEnded} />
      )}
      {tab === 'rounds' ? (
        <Rounds
          prId={id}
          showPending={showPending}
          pushTarget={pushTarget}
          pushRefusal={detail.pushRefusal}
          runs={runs}
          comments={comments}
          unresolvedThreads={unresolvedThreads}
          roundOf={roundOf}
          onDelete={deleteComment}
          onEdit={editComment}
          onRunFinished={refresh}
          onReviewed={reload}
          onRepliedOnGitHub={repliedOnGitHub}
          githubReplyOf={githubReplyOf}
          onFollowUp={followUp}
          onApproved={send}
          asked={asked}
          onDecided={decided}
          focusRound={focusRound}
        />
      ) : tab === 'discussion' ? (
        <Discussion
          prId={id}
          blocker={repo ? undefined : 'Set a local clone first'}
          comments={comments}
          roundOf={roundOf}
          sendBlocker={runBlocker}
          onAddFinding={addFindingComment}
          onSend={send}
          onReplyEnded={onReviewEnded}
        />
      ) : tab === 'reviews' ? (
        <Reviews
          prId={id}
          threads={githubThreads}
          comments={comments}
          roundOf={roundOf}
          sendBlocker={runBlocker}
          onAdd={addThreadComment}
          onSend={send}
        />
      ) : commitSha !== null ? (
        <CommitFilesChanged
          key={commitSha}
          prId={id}
          sha={commitSha}
          comments={comments}
          roundOf={roundOf}
          focusComment={focusComment}
          onAdd={addCommitComment}
          onDelete={deleteComment}
          onEdit={editComment}
          githubReplyOf={githubReplyOf}
          onFollowUp={followUp}
        />
      ) : roundRunId !== null ? (
        <RoundFilesChanged
          key={roundRunId}
          prId={id}
          run={runs.find((r) => r.id === roundRunId) ?? null}
          unresolvedThreads={unresolvedThreads}
          review={
            roundRunId === tipRunId(runs)
              ? {
                  pushTarget,
                  blocker: running ? 'Wait for the agent to finish' : undefined,
                  pushBlocker: detail.pushRefusal ?? undefined,
                  onReviewed: reload,
                }
              : null
          }
          comments={comments}
          roundOf={roundOf}
          focusComment={focusComment}
          viewed={viewed}
          onAdd={addRoundComment}
          onDelete={deleteComment}
          onEdit={editComment}
          onViewed={markViewed}
          onRepliedOnGitHub={repliedOnGitHub}
          githubReplyOf={githubReplyOf}
          onFollowUp={followUp}
        />
      ) : (
        <FilesChanged
          files={files}
          comments={comments.filter((c) => c.baseSha === null)}
          githubThreads={githubThreads ?? undefined}
          roundOf={roundOf}
          focusComment={focusComment}
          focusThread={focusThread}
          runId={null}
          viewed={viewed}
          triage={triage}
          grouping={grouping}
          onGroup={group}
          onAdd={addComment}
          onDelete={deleteComment}
          onEdit={editComment}
          onViewed={markViewed}
          onOpen={openInEditor}
          githubReplyOf={githubReplyOf}
          onFollowUp={followUp}
          testCheck={
            repo && testCheck.check && {
              check: testCheck.check,
              onStart: testCheck.start,
              onStop: testCheck.stop,
              onReload: testCheck.reload,
              onCommand: saveTestCommand,
            }
          }
        />
      )}
    </section>
  )
}

/** `review` is set when this round's commits can be pushed or discarded now. */
type RoundFilesChangedProps = {
  prId: number
  run: AgentRun | null
  review: Review | null
  unresolvedThreads: Set<string>
  comments: ReviewComment[]
  roundOf: (runId: number) => number
  focusComment: number | null
  viewed: ViewedChange[]
  onAdd: (runId: number, comment: NewReviewComment) => Promise<void>
  onDelete: (id: number) => void
  onEdit: (id: number, body: string) => Promise<void>
  onViewed: (change: ViewedChange, viewed: boolean) => void
  onRepliedOnGitHub: (reply: CommentReply) => void
  githubReplyOf: (comment: ReviewComment) => GitHubReply | undefined
  onFollowUp: (comment: ReviewComment, body: string) => Promise<void>
}

function RoundFilesChanged(props: RoundFilesChangedProps) {
  const { prId, run, review, unresolvedThreads, comments, roundOf, focusComment, viewed, onAdd, onDelete, onEdit, onViewed } = props
  const { onRepliedOnGitHub, githubReplyOf, onFollowUp } = props
  const [files, setFiles] = useState<FileDiff[] | null>(null)
  const [detail, setDetail] = useState<AgentRunDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const runId = run?.id

  useEffect(() => {
    if (runId === undefined) return
    api.getRunFiles(runId).then(setFiles, (e: Error) => setError(e.message))
    api.getRun(runId).then(setDetail, (e: Error) => setError(e.message))
  }, [runId])

  if (!run?.startSha || !run.endSha) {
    return (
      <p className="flash flash-danger">
        <AlertIcon size={16} />
        <span className="flash-message">
          This round has no commits to show. <a href={`#/prs/${prId}/files`}>Show all changes</a>
        </span>
      </p>
    )
  }

  return (
    <div>
      <p className="files-scope">
        <GitCommitIcon size={16} />
        <span>
          Changes from <strong>Round {roundOf(run.id)}</strong>{' '}
          <code>{run.startSha.slice(0, 7)}..{run.endSha.slice(0, 7)}</code>
        </span>
        <a href={`#/prs/${prId}/files`}>Show all changes</a>
      </p>
      {detail && (
        <RoundReviewBox
          prId={prId}
          run={{ ...detail, outcome: run.outcome }}
          comments={comments.filter((c) => c.runId === run.id)}
          review={review}
          unresolvedThreads={unresolvedThreads}
          onPosted={onRepliedOnGitHub}
        />
      )}
      {error && (
        <p className="flash flash-danger">
          <AlertIcon size={16} />
          <span className="flash-message">{error}</span>
        </p>
      )}
      {!files && !error && <div className="skeleton skeleton-file" aria-busy="true" aria-label="Loading changes" />}
      {files && (
        <FilesChanged
          files={files}
          runId={run.id}
          comments={comments.filter((c) => c.baseSha === run.startSha && c.commitSha === run.endSha)}
          roundOf={roundOf}
          focusComment={focusComment}
          viewed={viewed}
          onAdd={(comment) => onAdd(run.id, comment)}
          onDelete={onDelete}
          onEdit={onEdit}
          onViewed={onViewed}
          onOpen={(path, line) => api.openInEditor(prId, path, line)}
          githubReplyOf={githubReplyOf}
          onFollowUp={onFollowUp}
        />
      )}
    </div>
  )
}

type CommitFilesChangedProps = {
  prId: number
  sha: string
  comments: ReviewComment[]
  roundOf: (runId: number) => number
  focusComment: number | null
  onAdd: (sha: string, comment: NewReviewComment) => Promise<void>
  onDelete: (id: number) => void
  onEdit: (id: number, body: string) => Promise<void>
  githubReplyOf: (comment: ReviewComment) => GitHubReply | undefined
  onFollowUp: (comment: ReviewComment, body: string) => Promise<void>
}

function CommitFilesChanged(props: CommitFilesChangedProps) {
  const { prId, sha, comments, roundOf, focusComment, onAdd, onDelete, onEdit, githubReplyOf, onFollowUp } = props
  const [detail, setDetail] = useState<CommitDetail | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    api.getCommit(prId, sha).then(setDetail, (e: Error) => setError(e.message))
  }, [prId, sha])

  if (error) {
    return (
      <p className="flash flash-danger">
        <AlertIcon size={16} />
        <span className="flash-message">
          {error}. <a href={`#/prs/${prId}/files`}>Show all changes</a>
        </span>
      </p>
    )
  }
  if (!detail) return <div className="skeleton skeleton-file" aria-busy="true" aria-label="Loading changes" />

  const { runId, commit, files } = detail
  return (
    <div>
      <p className="files-scope">
        <GitCommitIcon size={16} />
        <span>
          Changes from <strong><Text>{commit.subject}</Text></strong> <code title={commit.sha}>{commit.sha.slice(0, 7)}</code>
        </span>
        <a href={`#/prs/${prId}/files/${runId}`}>Show all of Round {roundOf(runId)}</a>
        <a href={`#/prs/${prId}/files`}>Show all changes</a>
      </p>
      <FilesChanged
        files={files}
        runId={runId}
        comments={comments.filter((c) => c.baseSha === commit.parent && c.commitSha === commit.sha)}
        roundOf={roundOf}
        focusComment={focusComment}
        viewed={NO_VIEWED}
        onAdd={(comment) => onAdd(commit.sha, comment)}
        onDelete={onDelete}
        onEdit={onEdit}
        onOpen={(path, line) => api.openInEditor(prId, path, line)}
        githubReplyOf={githubReplyOf}
        onFollowUp={onFollowUp}
      />
    </div>
  )
}

type RoundReviewBoxProps = {
  prId: number
  run: AgentRunDetail
  comments: ReviewComment[]
  review: Review | null
  unresolvedThreads: Set<string>
  onPosted: (reply: CommentReply) => void
}

function RoundReviewBox({ prId, run, comments, review, unresolvedThreads, onPosted }: RoundReviewBoxProps) {
  const count = run.commits.length
  const answered = run.replies.length
  return (
    <>
      <div className="box round-review">
        <div className="box-row">
          <GitCommitIcon size={16} />
          <span>
            <strong>Agent</strong> added {count} commit{count === 1 ? '' : 's'}
          </span>
          <OutcomeLabel outcome={run.outcome} />
          <a href={`#/prs/${prId}?round=${run.id}`}>
            {answered > 0 ? `${answered} comment${answered === 1 ? '' : 's'} answered` : 'Show the round'}
          </a>
          <div className="round-review-actions">
            <RoundReview run={run} count={count} review={review} />
          </div>
        </div>
      </div>
      <GitHubReplies run={run} comments={comments} unresolved={unresolvedThreads} onPosted={onPosted} />
    </>
  )
}

const NO_VIEWED: ViewedChange[] = []

const toastThreadsError = (e: Error) => toast(`GitHub did not send the review threads. ${e.message}`, 'attention')

type UncommittedChangesProps = { prId: number; paths: string[]; onDiscarded: (uncommitted: string[]) => void }

function UncommittedChanges({ prId, paths, onDiscarded }: UncommittedChangesProps) {
  const [step, setStep] = useState<'idle' | 'confirm' | 'discarding'>('idle')

  async function discard() {
    setStep('discarding')
    try {
      onDiscarded((await api.discardUncommitted(prId)).uncommitted)
    } catch (e) {
      toast((e as Error).message)
    }
    setStep('idle')
  }

  return (
    <div className="flash flash-attention">
      <AlertIcon size={16} />
      <span className="flash-message">
        The agent&apos;s worktree has uncommitted changes. Rounds keep only commits, so the next round can&apos;t
        start until you discard them.
      </span>
      {step === 'idle' ? (
        <button className="btn btn-danger" onClick={() => setStep('confirm')}>
          <TrashIcon size={16} />
          Discard changes
        </button>
      ) : (
        <span className="flash-actions">
          <button className="btn" disabled={step === 'discarding'} onClick={() => setStep('idle')}>Cancel</button>
          <button className="btn btn-danger" disabled={step === 'discarding'} onClick={discard} autoFocus>
            {step === 'discarding' ? 'Discarding…' : 'Discard all changes'}
          </button>
        </span>
      )}
      <ul className="flash-list">
        {paths.map((p) => <li key={p}>{p}</li>)}
      </ul>
    </div>
  )
}

function RepoSetup({ owner, repo, onSaved }: { owner: string; repo: string; onSaved: (repo: Repo) => void }) {
  const [clonePath, setClonePath] = useState('')
  const [error, setError] = useState<string | null>(null)

  async function save(event: FormEvent) {
    event.preventDefault()
    setError(null)
    try {
      onSaved(await api.saveRepo(owner, repo, clonePath))
    } catch (e) {
      setError((e as Error).message)
    }
  }

  return (
    <form className="flash flash-attention" onSubmit={save}>
      <AlertIcon size={16} />
      <span className="flash-message">
        Agents work in a git worktree of your local clone of <strong>{owner}/{repo}</strong>.
      </span>
      <input
        className="form-control"
        value={clonePath}
        onChange={(e) => setClonePath(e.target.value)}
        placeholder={`~/code/${repo}`}
        aria-label={`Path to your local clone of ${owner}/${repo}`}
      />
      <button className="btn" disabled={!clonePath.trim()}>Save clone path</button>
      {error && <p className="inline-error">{error}</p>}
    </form>
  )
}

function PullRequestSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading pull request">
      <div className="skeleton skeleton-title" />
      <div className="skeleton skeleton-meta" />
      <div className="skeleton skeleton-file" />
    </div>
  )
}
