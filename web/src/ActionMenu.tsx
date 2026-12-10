import { KebabHorizontalIcon } from '@primer/octicons-react'
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type ToggleEvent } from 'react'

export type MenuItem = { label: string; icon: ReactNode; onSelect: () => void }

/** A "⋯" button that opens `items` in a menu under its right edge; `label` names the button for screen readers. */
export function ActionMenu({ label, items, className = '' }: { label: string; items: MenuItem[]; className?: string }) {
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (!open) return
    const close = () => menu.current?.hidePopover()
    addEventListener('scroll', close, { capture: true, passive: true })
    addEventListener('resize', close)
    return () => {
      removeEventListener('scroll', close, { capture: true })
      removeEventListener('resize', close)
    }
  }, [open])

  function onBeforeToggle(event: ToggleEvent<HTMLDivElement>) {
    if (event.newState !== 'open' || !button.current) return
    const { bottom, right } = button.current.getBoundingClientRect()
    event.currentTarget.style.top = `${bottom + 4}px`
    event.currentTarget.style.right = `${document.documentElement.clientWidth - right}px`
  }

  function onToggle(event: ToggleEvent<HTMLDivElement>) {
    const opened = event.newState === 'open'
    setOpen(opened)
    if (opened) event.currentTarget.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const all = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    const step = event.key === 'ArrowDown' ? 1 : -1
    all[(all.indexOf(document.activeElement as HTMLButtonElement) + step + all.length) % all.length]?.focus()
  }

  return (
    <>
      <button
        ref={button}
        className={`btn btn-sm btn-invisible btn-icon ${className}`}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        popoverTarget={id}
      >
        <KebabHorizontalIcon size={16} />
      </button>
      <div
        ref={menu}
        id={id}
        popover="auto"
        role="menu"
        aria-label={label}
        className="menu"
        onBeforeToggle={onBeforeToggle}
        onToggle={onToggle}
        onKeyDown={onKeyDown}
      >
        {items.map((item) => (
          <button
            key={item.label}
            role="menuitem"
            className="menu-item"
            onClick={() => {
              menu.current?.hidePopover()
              item.onSelect()
            }}
          >
            {item.icon}
            {item.label}
          </button>
        ))}
      </div>
    </>
  )
}
