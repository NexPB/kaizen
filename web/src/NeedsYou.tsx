import { CheckCircleIcon, LinkExternalIcon } from '@primer/octicons-react'
import { buckets, type Need } from './needs.ts'
import { PullRequestStateIcon } from './PullRequestState.tsx'

/** `needs` grouped by bucket; `loading` while GitHub has not answered, `waiting` as `needsYou` counts it. */
export function NeedsYou({ needs, waiting, loading }: { needs: Need[]; waiting: number; loading: boolean }) {
  return (
    <>
      {buckets.map(({ key, title, Icon, className }) => {
        const rows = needs.filter((n) => n.bucket === key)
        if (rows.length === 0) return null
        return (
          <div key={key} className="box needs-box">
            <h2 className="box-header needs-header">
              <Icon size={16} className={className} />
              {title}
              <span className="counter">{rows.length}</span>
            </h2>
            {rows.map((need) => (
              <div key={need.url} className="box-row pr-row">
                <span className="pr-row-icon">
                  <PullRequestStateIcon pr={need} />
                </span>
                <div className="pr-row-main">
                  <a href={need.href} className="pr-row-title">{need.title}</a>
                  {need.isDraft && <span className="label">Draft</span>}
                  <p className="pr-row-meta">
                    {need.owner}/{need.repo}#{need.number} · {need.reasons.filter(Boolean).join(' · ')}
                  </p>
                </div>
                <a
                  className="btn btn-sm btn-invisible pr-row-action"
                  href={need.url}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`Open ${need.owner}/${need.repo}#${need.number} on GitHub`}
                  title="Open on GitHub"
                >
                  <LinkExternalIcon size={16} />
                </a>
              </div>
            ))}
          </div>
        )
      })}
      {loading && (
        <div className="box needs-box" aria-busy="true">
          <div className="box-row">
            <span className="muted">Asking GitHub for review requests and the state of your pull requests…</span>
          </div>
        </div>
      )}
      {!loading && needs.length === 0 && (
        <div className="box">
          <div className="box-empty">
            <CheckCircleIcon size={24} />
            <h2>Nothing needs you</h2>
            <p className="muted">
              Finished rounds, code reviews, comments to send, review requests and feedback on your pull requests
              show here.
            </p>
          </div>
        </div>
      )}
      {waiting > 0 && (
        <p className="muted needs-waiting">
          {waiting} more of your pull requests {waiting === 1 ? 'waits' : 'wait'} on reviewers or checks.{' '}
          <a href="#/created">See all you created</a>
        </p>
      )}
    </>
  )
}
