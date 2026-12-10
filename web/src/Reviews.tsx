import type { GitHubThread, ReviewComment } from '@kaizen/server/types'
import { ChevronDownIcon, ChevronRightIcon, CommentDiscussionIcon } from '@primer/octicons-react'
import { useState } from 'react'
import { BatchBar } from './BatchBar.tsx'
import { Composer, GitHubThreadBox } from './Comment.tsx'
import { quoteThread } from './thread.ts'

/**
 * The PR's GitHub review threads, unresolved first. `threads` is null while GitHub has not answered.
 * `onAdd` saves the comment made from a thread for the next round. `onSend` sends the next round; `sendBlocker`
 * says why it cannot be sent, whatever it holds.
 */
type Props = {
  prId: number
  threads: GitHubThread[] | null
  comments: ReviewComment[]
  roundOf: (runId: number) => number
  sendBlocker: string | undefined
  onAdd: (thread: GitHubThread, body: string) => Promise<void>
  onSend: () => Promise<void>
}

export function Reviews({ prId, threads, comments, roundOf, sendBlocker, onAdd, onSend }: Props) {
  const [composing, setComposing] = useState<string | null>(null)
  const [resolvedShown, setResolvedShown] = useState(false)
  const [picked, setPicked] = useState<Set<string>>(() => new Set())
  if (!threads) return <div className="skeleton skeleton-file" aria-busy="true" aria-label="Loading review threads" />

  const added = new Map(comments.flatMap((c) => (c.githubThreadId ? [[c.githubThreadId, c] as const] : [])))
  const byPlace = (a: GitHubThread, b: GitHubThread) => a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0)
  const open = threads.filter((t) => !t.resolved).sort(byPlace)
  const resolved = threads.filter((t) => t.resolved).sort(byPlace)
  const toAdd = open.filter((t) => picked.has(t.id) && !added.has(t.id))

  function pick(id: string, on: boolean) {
    setPicked((p) => {
      const next = new Set(p)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  }

  async function addPicked(send: boolean) {
    for (const t of toAdd) await onAdd(t, quoteThread(t))
    setPicked(new Set())
    if (send) await onSend()
  }

  async function add(thread: GitHubThread, body: string) {
    await onAdd(thread, body)
    setComposing(null)
  }

  const item = (t: GitHubThread) => (
    <li key={t.id} className="review">
      <GitHubThreadBox
        thread={t}
        showPath
        // An outdated thread's lines are not in the PR's diff, so it links nowhere.
        pathHref={!t.outdated && !t.resolved ? `#/prs/${prId}/files?thread=${t.id}` : undefined}
        added={added.get(t.id)}
        roundOf={roundOf}
        onAdd={!t.resolved && composing !== t.id ? () => setComposing(t.id) : undefined}
        picked={picked.has(t.id)}
        onPick={t.resolved ? undefined : (on) => pick(t.id, on)}
      />
      {composing === t.id && (
        <Composer
          range={null}
          initialBody={quoteThread(t)}
          onBody={() => {}}
          onSubmit={(body) => add(t, body)}
          onCancel={() => setComposing(null)}
        />
      )}
    </li>
  )

  return (
    <section className="reviews">
      {open.length === 0 ? (
        <div className="box box-empty">
          <CommentDiscussionIcon size={24} />
          <h2>No open review threads</h2>
          <p className="muted">Threads left on the pull request on GitHub show here, to add to the next round.</p>
        </div>
      ) : (
        <ul className="review-list">{open.map(item)}</ul>
      )}
      {resolved.length > 0 && (
        <>
          <button
            className="btn btn-invisible btn-sm reviews-resolved"
            aria-expanded={resolvedShown}
            onClick={() => setResolvedShown(!resolvedShown)}
          >
            {resolvedShown ? <ChevronDownIcon size={16} /> : <ChevronRightIcon size={16} />}
            {resolved.length} resolved
          </button>
          {resolvedShown && <ul className="review-list">{resolved.map(item)}</ul>}
        </>
      )}
      <BatchBar
        count={toAdd.length}
        noun={['thread', 'threads']}
        sendBlocker={sendBlocker}
        onAdd={addPicked}
        onClear={() => setPicked(new Set())}
      />
    </section>
  )
}
