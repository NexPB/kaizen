import { BookIcon, XIcon } from '@primer/octicons-react'
import { useId, useRef } from 'react'
import { Markdown } from './Markdown.tsx'

/** A button that opens the PR's description in a dialog; renders nothing when the description is blank. */
export function Description({ markdown }: { markdown: string }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  if (!markdown.trim()) return null
  return (
    <>
      <button type="button" className="btn btn-sm pr-description" onClick={() => dialog.current?.showModal()}>
        <BookIcon size={16} />
        Description
      </button>
      {/* The readme fills the dialog, so a click that lands on the dialog itself is on the backdrop. */}
      <dialog
        ref={dialog}
        className="readme-dialog"
        aria-labelledby={titleId}
        onClick={(e) => e.target === e.currentTarget && e.currentTarget.close()}
      >
        <div className="readme">
          <header className="readme-head">
            <BookIcon size={16} />
            <h2 id={titleId}>Description</h2>
            <button
              type="button"
              className="btn btn-sm btn-invisible btn-icon"
              aria-label="Close"
              onClick={() => dialog.current?.close()}
            >
              <XIcon size={16} />
            </button>
          </header>
          <div className="readme-body markdown">
            <Markdown>{markdown}</Markdown>
          </div>
        </div>
      </dialog>
    </>
  )
}
